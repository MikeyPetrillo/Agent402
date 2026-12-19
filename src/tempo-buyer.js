// Tempo (MPP) buyer: the server's DEDICATED spending wallet for buying from OTHER
// MPP sellers and reselling the result for a buyer's request, the Tempo counterpart of x402-buyer.js's
// Base/Algorand spending wallets. Same doctrine throughout:
//
//   - a DEDICATED hot wallet (TEMPO_UPSTREAM_BUYER_KEY, an EVM private key -
//     Tempo is secp256k1, so this can be the same address as the Base spending
//     wallet, funded separately with USDC on Tempo). NEVER the treasury, NEVER
//     the CI burner. Absent key = the Tempo leg is off; nothing else changes.
//   - ASSET PIN: pays ONLY USDC.e on Tempo (0x20C0…8b50, the currency 138 of
//     141 mpp.dev registry sellers quote and mppx's own mainnet default). A
//     seller quoting anything else is refused before any signing.
//   - MARGIN GUARD: the live 402's amount must be <= maxAtomic; a seller cannot
//     quote a cheap registry price and charge a dear one.
//   - SANCTIONS SCREEN: the recipient is screened against the OFAC SDN address
//     map before signing; a listed recipient, or no list held, is refused.
//   - PROVEN SELLERS ONLY: before signing, the challenge's recipient must show
//     recent inbound USDC.e transfers on-chain (rpc.tempo.xyz eth_getLogs) -
//     the same "route only to sellers with real settled volume" gate the Base
//     leg enforces via the leaderboard, measured live 2026-08-18: Firecrawl
//     4,184 / Exa 2,129 inbound transfers in ~15h vs 0 for two others. Fails
//     CLOSED on RPC error (no proof, no spend).
//   - Settlement is the SELLER's relay broadcast of OUR signed credential; we
//     hold no relay key here. mppx signs pull credentials validBefore = now+25s,
//     so we sign and send immediately - a slow seller is bounded by their own
//     window, never by ours.
import { assertNotOwnPayout } from "./own-wallets.js";
import { assertRouterBuysFrom } from "./router-listed-only.js";
import { createHash } from "node:crypto";
import { assertSigningAllowed } from "./signing-halt.js";
import { assertPayoutScreened } from "./tools/sanctions-kit.js";
import { recordSignedPurchase } from "./router-purchases.js";
import { ROUTER_UA, noteSellerDeliveryFailure, clearSellerDeliveryFailure, deliveryMemoSeller, isCallerInputStatus, buyerAddressGuardOn, deliveryInputKey, deliveryFailureIsInputFault } from "./x402-buyer.js";
import { noteSellerDeliveryOutcome } from "./seller-reputation.js";
import { recordUpstreamSpend } from "./stats.js";
import { recordOutbound } from "./outbound-ledger.js";
import { assertPublicUrl, ssrfDispatcher } from "./tools/fetch-guard.js";
import { fetchAgent } from "./fetch-dispatcher.js";
import { withDistrust } from "./tls-distrust.js";
// Used only while a suite has turned the address guard off
// (__setBuyerAddressGuardForTest in x402-buyer.js); still refuses a distrusted chain.
const unguardedDispatcher = fetchAgent({ connect: withDistrust() });
import { readBytesCapped, readTextCapped, decodeUtf8, readJsonCapped, rpcAnswerCap } from "./capped-body.js";
import { markNotSellerBody } from "./response-observation.js";
import { noteHostRequest } from "./seller-load.js"; // the request log /crawler describes
import { noteFundingReading } from "./funding-runway.js";


/** The tempo/charge challenge this wallet pays: the first one it CAN pay (USDC.e,
 *  Tempo mainnet or no chain named, no split recipients), else the first
 *  tempo/charge one so the refusal names what was offered. An unpayable entry
 *  listed ahead of a payable one never decides the purchase. Pure; exported
 *  for tests. */
// The method details this wallet has vetted, and nothing else. mppx's charge
// client reads each of these and none changes the token paid or the payee
// beyond what the checks here pin (chain, splits, modes; the fee payer
// sponsors gas; mppx writes its own memo). `machineTokenEnabled: true` makes
// mppx pay through a machine-token swap route, from another token than the
// USDC.e the refusal proof watches, so it is refused, and so is any key not
// listed: a detail this wallet does not understand may change what is paid.
const VETTED_METHOD_DETAILS = new Set(["chainId", "feePayer", "splits", "supportedModes", "memo", "machineTokenEnabled"]);

// SELLER-WRITTEN CHALLENGE TEXT NEVER REACHES A MESSAGE AS WRITTEN. These
// refusals are relayed to the buyer (route-execute), so each names a seller
// value only when it has the plain shape of what it claims to be (a short
// identifier, a token address, a chain number), and our own fixed words
// otherwise.
const plainName = (v) => (typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(v) ? v : null);
const plainAddress = (v) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : null);

/** Why a charge request's method details cannot be paid by this wallet, or
 *  null when they can. Pure; exported for tests. */
export function methodDetailsRefusal(req) {
  const md = req?.methodDetails;
  if (md === undefined || md === null) return null;
  if (typeof md !== "object" || Array.isArray(md)) return "Seller's challenge carries unreadable method details; nothing was signed";
  if (md.machineTokenEnabled !== undefined && md.machineTokenEnabled !== false) return "Seller's challenge enables a machine-token route, which pays from another token than USDC.e; nothing was signed";
  const unknown = Object.keys(md).filter((k) => !VETTED_METHOD_DETAILS.has(k));
  if (unknown.length) {
    const named = unknown.slice(0, 3).map(plainName).filter(Boolean);
    return `Seller's challenge carries a method detail this wallet does not know${named.length ? ` (${named.join(", ")})` : ""}; nothing was signed`;
  }
  // Pull only (defaultCredentialFactory): a challenge with no pull mode is
  // refused here, before any read or signing, whatever mppx's client would
  // say of it (0.22.3 threw "does not support pull mode"; 0.22.13 skips the
  // challenge at selection, "No method found"). Absent modes mean mppx's
  // default, which includes pull; the agent402-mcp wallet reads them the same.
  const modes = md.supportedModes;
  if (modes !== undefined && modes !== null) {
    if (!Array.isArray(modes)) return "Seller's challenge carries unreadable payment modes; nothing was signed";
    if (!modes.includes("pull")) return "Seller accepts only push-mode Tempo payment, which this wallet does not send; nothing was signed";
  }
  return null;
}

/**
 * Why a minted pull credential does not pay exactly what was checked, or null
 * when it does: the credential must be a sender-signed Tempo transaction with
 * ONE call, to USDC.e, a `transfer` or `transferWithMemo` of exactly
 * `amountAtomic` to `recipient`, carrying no native value. The Tempo
 * counterpart of payX402's signed-value assert: whatever built the
 * credential, what leaves this process is what the quote, the ceiling and the
 * recipient checks were applied to. Exported for tests.
 */
export async function credentialPaymentRefusal(credential, { amountAtomic, recipient }) {
  let tx;
  try {
    const { Credential } = await import("mppx");
    const payload = Credential.deserialize(String(credential)).payload;
    if (payload?.type !== "transaction" || typeof payload.signature !== "string") return "the credential is not a signed transaction";
    const { TxEnvelopeTempo } = await import("ox/tempo");
    tx = TxEnvelopeTempo.deserialize(payload.signature);
  } catch { return "the credential does not decode"; }
  const calls = Array.isArray(tx?.calls) ? tx.calls : [];
  if (calls.length !== 1) return `the credential carries ${calls.length} calls, not one transfer`;
  const [call] = calls;
  if (String(call?.to || "").toLowerCase() !== TEMPO_USDC_LC) return "the credential's transfer is not in USDC.e";
  try { if (call.value !== undefined && call.value !== null && BigInt(call.value) !== 0n) return "the credential's call carries native value"; }
  catch { return "the credential's call carries an unreadable value"; }
  let decoded;
  try {
    const { decodeFunctionData } = await import("viem");
    const { Abis } = await import("viem/tempo");
    decoded = decodeFunctionData({ abi: Abis.tip20, data: call.data || "0x" });
  } catch { return "the credential's call does not decode as a transfer"; }
  if (decoded.functionName !== "transfer" && decoded.functionName !== "transferWithMemo") return `the credential's call is ${decoded.functionName}, not a transfer`;
  const [to, amount] = decoded.args || [];
  if (String(to || "").toLowerCase() !== String(recipient || "").toLowerCase()) return "the credential pays another recipient than the one checked";
  let want;
  try { want = BigInt(amountAtomic); } catch { return "the capped quote is not an integer"; }
  if (typeof amount !== "bigint" || amount !== want) return `the credential moves ${typeof amount === "bigint" ? Number(amount) / 1e6 : "an unreadable amount of"} USDC, not the capped quote ${Number(want) / 1e6}`;
  return null;
}

export function pickTempoChallenge(challenges) {
  const charges = (Array.isArray(challenges) ? challenges : []).filter((c) => c?.method === "tempo" && c?.intent === "charge");
  const payable = (c) => {
    const req = c.request || {};
    if (String(req.currency || "").toLowerCase() !== TEMPO_USDC_LC) return false;
    const chainId = req.methodDetails?.chainId;
    if (chainId !== undefined && Number(chainId) !== TEMPO_CHAIN_ID) return false;
    if (methodDetailsRefusal(req)) return false;
    const splits = req.methodDetails?.splits;
    return splits === undefined || splits === null || (Array.isArray(splits) && splits.length === 0);
  };
  return charges.find(payable) || charges[0] || null;
}

export const TEMPO_CHAIN_ID = 4217;
export const TEMPO_CAIP2 = "eip155:4217";
/** USDC.e on Tempo mainnet - the ecosystem's quote currency (mppx defaults.tokens.usdc). */
export const TEMPO_USDC = "0x20C000000000000000000000b9537d11c60E8b50";
const TEMPO_USDC_LC = TEMPO_USDC.toLowerCase();
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const DEFAULT_MAX_BYTES = 512 * 1024;
// Least time left at which a credential is still minted and sent.
const MIN_MINT_MS = 3000;

const rpcUrl = () => process.env.TEMPO_RPC_URL || "https://rpc.tempo.xyz";
export const tempoBuyerConfigured = () => !!(process.env.TEMPO_UPSTREAM_BUYER_KEY || "").trim();

function bad(message, statusCode = 502) { const e = new Error(message); e.statusCode = statusCode; return e; }

async function rpc(method, params, { timeoutMs = 15000 } = {}) {
  const res = await fetch(rpcUrl(), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await readJsonCapped(res, rpcAnswerCap(method));
  if (j.error) throw new Error(`tempo rpc ${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

// ---- proven-seller gate ---------------------------------------------------
// rpc.tempo.xyz caps eth_getLogs at 100k blocks (~15h at ~0.56s/block); one
// recipient-filtered query over 99k blocks answers in ~1s. Cached per
// recipient so a routed burst does not re-scan the chain per call.
const PROOF_BLOCKS = 99_000;
const PROOF_TTL_MS = 30 * 60 * 1000;
const proofCache = new Map(); // recipientLc -> { at, count, payers }
export const tempoMinSettled = () => Number(process.env.SOR_TEMPO_MIN_SETTLED_TX ?? 20);
/** Distinct payers the Tempo floor also requires, the Base floor's rule
 *  (SOR_MIN_DISTINCT_PAYERS, default 3). A malformed value reads as the default. */
export const tempoMinPayers = () => {
  const raw = process.env.SOR_TEMPO_MIN_DISTINCT_PAYERS ?? process.env.SOR_MIN_DISTINCT_PAYERS;
  const n = Number(raw);
  return raw === undefined || raw === "" || !Number.isFinite(n) || n < 0 ? 3 : n;
};

const topicAddr = (t) => (typeof t === "string" && /^0x[0-9a-fA-F]{64}$/.test(t) ? "0x" + t.slice(26).toLowerCase() : null);
let ourWalletsCache = null;
async function defaultOurWallets() {
  if (!ourWalletsCache) {
    try { ourWalletsCache = (await import("./revenue-live.js")).OUR_EVM_WALLETS; } catch { ourWalletsCache = new Set(); }
  }
  return ourWalletsCache;
}

/**
 * The settlement evidence a recipient's Transfer logs carry (2026-09-28).
 * A transfer from the recipient to ITSELF is not a buyer, and neither is one
 * from our own wallets (the Tempo spending wallet pays the sellers it routes
 * to, and money we sent a seller must not count toward the floor deciding
 * whether we send it more) - the same two exclusions the Base scan makes
 * (src/leaderboard.js foldTransfers). `payers` is the distinct senders left;
 * a log with no readable sender counts as a transfer and names no payer.
 */
export function tempoEvidenceFromLogs(recipient, logs, ourWallets = null) {
  const self = String(recipient || "").toLowerCase();
  const ours = new Set([...(ourWallets || [])].map((w) => String(w).toLowerCase()));
  const payers = new Set();
  let count = 0;
  for (const log of Array.isArray(logs) ? logs : []) {
    const from = topicAddr(log?.topics?.[1]);
    if (from && (from === self || ours.has(from))) continue;
    count++;
    if (from) payers.add(from);
  }
  return { count, payers: payers.size };
}

/** Inbound USDC.e evidence for `recipient` over the last ~15h of blocks:
 *  { count, payers }. Injectable rpc for tests. Throws on RPC failure
 *  (callers fail closed). A primed entry with no payer figure carries
 *  `payers: undefined`. */
export async function tempoInboundEvidence(recipient, { rpcFn = rpc, now = Date.now(), ourWallets = null } = {}) {
  const key = String(recipient).toLowerCase();
  const hit = proofCache.get(key);
  if (hit && now - hit.at < PROOF_TTL_MS) return { count: hit.count, payers: hit.payers };
  const latest = parseInt(await rpcFn("eth_blockNumber", []), 16);
  const from = "0x" + Math.max(0, latest - PROOF_BLOCKS).toString(16);
  const topic = "0x" + key.slice(2).padStart(64, "0");
  const logs = await rpcFn("eth_getLogs", [{ fromBlock: from, toBlock: "latest", address: TEMPO_USDC, topics: [TRANSFER_TOPIC, null, topic] }]);
  const ev = tempoEvidenceFromLogs(key, logs, ourWallets || await defaultOurWallets());
  proofCache.set(key, { at: now, count: ev.count, payers: ev.payers });
  return ev;
}
/** The transfer count alone (the older interface). */
export async function tempoInboundCount(recipient, opts = {}) {
  return (await tempoInboundEvidence(recipient, opts)).count;
}
export function __testResetProofCache() { proofCache.clear(); }
/** Seed the proven-seller cache from an external read (the MPP leaderboard's
 *  batched scan, src/mpp-leaderboard.js) so a routed buy to a ranked seller
 *  does not re-scan the chain. Same TTL as a direct read. `payers`: the
 *  distinct payers the read saw, when it knows them. */
export function primeTempoInboundCount(recipient, count, now = Date.now(), payers = undefined) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(recipient)) || !Number.isFinite(count)) return;
  proofCache.set(String(recipient).toLowerCase(), { at: now, count: Math.max(0, count | 0), payers: Number.isFinite(payers) ? Math.max(0, payers | 0) : undefined });
}
/** The JSON-RPC client the gate uses (exported so the leaderboard shares the
 *  endpoint + timeout, and tests inject a stub in one place). */
export const tempoRpc = (method, params, opts) => rpc(method, params, opts);

// ---- was a pull credential used? (chain truth after its expiry) ------------
// A pull credential is a sender-signed Tempo transaction on an expiring nonce:
// it can be included only in a block whose timestamp is below its
// validBefore. So once the chain's head has reached validBefore, the question
// "did it move money" has a final answer on chain: a USDC.e Transfer from the
// credential's signer between its signing and that head block, or none. The
// read takes every Transfer from the signer to anyone, so another payment from
// the same wallet in the window reads as used (the safe direction), never the
// reverse.
// The window starts at a chain head the buyer read before sending the
// credential (less this margin), never at a wall-clock time: a host clock
// running ahead cannot move the start past the block that carried the
// transfer.
const START_MARGIN_BLOCKS = 10;

/** The chain's head block number, read before a credential is sent (the
 *  log window's start). Throws on an unreadable answer. */
export async function tempoHeadNumber({ rpcFn = rpc } = {}) {
  const n = parseInt(await rpcFn("eth_blockNumber", [], { timeoutMs: 3000 }), 16);
  if (!Number.isInteger(n) || n < 0) throw new Error("unreadable block number");
  return n;
}

async function credentialExpiry(credential) {
  try {
    const { Credential } = await import("mppx");
    const payload = Credential.deserialize(String(credential)).payload;
    if (payload?.type !== "transaction" || typeof payload.signature !== "string") return null;
    const { TxEnvelopeTempo } = await import("ox/tempo");
    const tx = TxEnvelopeTempo.deserialize(payload.signature);
    const validBefore = Number(tx?.validBefore);
    const from = String(tx?.from || "").toLowerCase();
    if (!Number.isInteger(validBefore) || validBefore <= 0 || !/^0x[0-9a-f]{40}$/.test(from)) return null;
    // A sponsored (0x78) envelope names its sender rather than recovering it:
    // with the spending wallet configured, it must be that wallet.
    const acct = await account();
    if (acct && acct.address.toLowerCase() !== from) return null;
    // The transaction's own hash, when the credential fixes it: a complete,
    // canonical, sender-signed 0x76 envelope (mppx's transactionHash rule). A
    // sponsored one (a 0x78 envelope, or a 0x76 awaiting a fee payer) gets its
    // final hash from the fee payer's co-signature, so it has none here.
    let hash = null;
    if (payload.signature.startsWith(TxEnvelopeTempo.serializedType) && tx.signature && tx.feePayerSignature === undefined
      && TxEnvelopeTempo.serialize(tx) === payload.signature) hash = TxEnvelopeTempo.hash(tx);
    // transferWithMemo(address,uint256,bytes32): the memo is its last word.
    const data = (tx.calls || []).filter((c) => String(c?.to).toLowerCase() === TEMPO_USDC.toLowerCase()).map((c) => String(c.data || "")).find((d) => d.length === 2 + 8 + 3 * 64);
    return { validBefore, from, hash, memo: data ? "0x" + data.slice(-64).toLowerCase() : null, amount: data ? BigInt("0x" + data.slice(-128, -64)) : null };
  } catch { return null; }
}

// TransferWithMemo(address indexed from, address indexed to, uint256 amount, bytes32 indexed memo)
const MEMO_TRANSFER_TOPIC = "0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0";
/** Whether the transfer a credential signs reached `recipient`, by the memo it
 *  carries (src/charge-readers.js) and told by its transaction hash. A sponsored
 *  one has no hash, so a transfer of its amount under the memo shows it. Null until the chain's head is past the credential's validBefore. */
export async function tempoPaymentCharged(credential, { recipient, fromBlock, rpcFn = rpc } = {}) {
  const exp = await credentialExpiry(credential);
  if (!exp?.memo || !Number.isInteger(fromBlock)) return null;
  const head = await rpcFn("eth_getBlockByNumber", ["latest", false], { timeoutMs: 8000 });
  const number = parseInt(head?.number, 16), from = Math.max(0, fromBlock - START_MARGIN_BLOCKS);
  if (!(parseInt(head?.timestamp, 16) >= exp.validBefore) || !(number >= from) || number - from > PROOF_BLOCKS) return null;
  const word = (a) => "0x" + String(a).slice(2).toLowerCase().padStart(64, "0");
  const logs = await rpcFn("eth_getLogs", [{ fromBlock: "0x" + from.toString(16), toBlock: head.number, address: TEMPO_USDC, topics: [MEMO_TRANSFER_TOPIC, word(exp.from), word(recipient), exp.memo] }], { timeoutMs: 15000 });
  if (!Array.isArray(logs)) return null;
  // Ours is told by its hash when we have it.
  const amountOf = (l) => { try { return l?.data && l.data !== "0x" ? BigInt(l.data) : null; } catch { return null; } };
  if (exp.hash ? logs.some((l) => String(l?.transactionHash).toLowerCase() === exp.hash.toLowerCase()) : logs.some((l) => amountOf(l) === null || amountOf(l) === exp.amount)) return true;
  if (logs.length) return null; // a transfer under our memo, by another hash or amount: not told apart
  // Empty logs are only as good as the node that answered them (the rule of
  // tempoCredentialVerdict): no receipt of ours that succeeded, and the same head.
  // A sponsored payment has no hash to ask for, so it is never a "no" here.
  if (!exp.hash) return null;
  const receipt = await rpcFn("eth_getTransactionReceipt", [exp.hash], { timeoutMs: 8000 });
  if (receipt === undefined || (receipt !== null && parseInt(receipt.status, 16) !== 0)) return null;
  const again = await rpcFn("eth_getBlockByNumber", [head.number, false], { timeoutMs: 8000 });
  return head.hash && again?.hash === head.hash ? false : null;
}

/**
 * Whether a pull credential this wallet handed a seller moved money:
 * { used: false, expired: true } only when the chain's head has reached the
 * credential's validBefore, no USDC.e left its signer from `fromBlock` (a
 * head read before the credential was sent) through that head, the
 * credential's own transaction has no receipt, and the head block reads back
 * with the same hash after the log read; { used: true } when a transfer or the receipt
 * shows; null when that cannot be read inside `maxWaitMs` (an undecodable or
 * sponsored credential, no start block, an expiry past the wait, an RPC
 * failure, a head still short of the expiry, a head that changed under the
 * read). Exported for tests; `rpcFn` is injectable.
 */
export async function tempoCredentialVerdict(credential, { fromBlock, maxWaitMs = 0, rpcFn = rpc, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  if (!(Number(maxWaitMs) > 0) || !Number.isInteger(fromBlock) || fromBlock < 0) return null;
  const exp = await credentialExpiry(credential);
  if (!exp || !exp.hash) return null;
  // A head can reach validBefore no sooner than validBefore itself: an expiry
  // past the wait's end is no verdict now, without polling the chain for it.
  if (exp.validBefore * 1000 > deadline) return null;
  try {
    const block = async (tag) => {
      const b = await rpcFn("eth_getBlockByNumber", [tag, false], { timeoutMs: 8000 });
      const number = parseInt(b?.number, 16), timestamp = parseInt(b?.timestamp, 16);
      const hash = typeof b?.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(b.hash) ? b.hash.toLowerCase() : null;
      if (!Number.isFinite(number) || !Number.isFinite(timestamp) || !hash) throw new Error("unreadable block");
      return { number, timestamp, hash };
    };
    let head = await block("latest");
    while (head.timestamp < exp.validBefore) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await sleep(Math.min(1000, left));
      head = await block("latest");
    }
    const fromN = Math.max(0, fromBlock - START_MARGIN_BLOCKS);
    if (fromN > head.number || head.number - fromN > PROOF_BLOCKS) return null;
    const topic = "0x" + exp.from.slice(2).padStart(64, "0");
    const logs = await rpcFn("eth_getLogs", [{ fromBlock: "0x" + fromN.toString(16), toBlock: "0x" + head.number.toString(16), address: TEMPO_USDC, topics: [TRANSFER_TOPIC, topic] }], { timeoutMs: 15000 });
    if (!Array.isArray(logs)) return null;
    if (logs.length) return { used: true };
    // Empty logs are only as good as the node that answered them. The
    // credential's own transaction must have no receipt, and the head block
    // must read back unchanged after the log read; anything else is no
    // verdict, and the failure stays committed.
    const receipt = await rpcFn("eth_getTransactionReceipt", [exp.hash], { timeoutMs: 8000 });
    if (receipt !== null) return receipt === undefined ? null : { used: true };
    const again = await block("0x" + head.number.toString(16));
    if (again.number !== head.number || again.hash !== head.hash) return null;
    return { used: false, expired: true };
  } catch { return null; }
}

// ---- spending wallet status (for /api/gateway-status + the heartbeat) ------
let accountCache = null;
async function account() {
  const key = (process.env.TEMPO_UPSTREAM_BUYER_KEY || "").trim();
  if (!key) return null;
  if (accountCache && accountCache.key === key) return accountCache.acct;
  const { privateKeyToAccount } = await import("viem/accounts");
  const acct = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  accountCache = { key, acct };
  return acct;
}

/** The USDC.e balance of one Tempo address, in USD: a public read, no key. Throws when the RPC does not answer. */
export async function tempoUsdcBalanceOf(address) {
  const data = "0x70a08231" + String(address).toLowerCase().slice(2).padStart(64, "0");
  const hex = await rpc("eth_call", [{ to: TEMPO_USDC, data }, "latest"], { timeoutMs: 8000 });
  return Number(BigInt(hex)) / 1e6;
}

/** Bucketed status, numbers never exposed: unconfigured / ok / low / unknown. */
export async function tempoBuyerStatus() {
  const acct = await account();
  if (!acct) return { status: "unconfigured" };
  const low = Number(process.env.TEMPO_UPSTREAM_BUYER_LOW_USD ?? 0.5);
  try {
    const usd = await tempoUsdcBalanceOf(acct.address);
    noteFundingReading("tempo", usd, low);
    return { status: usd < low ? "low" : "ok", asset: "USDC.e", chain: TEMPO_CAIP2 };
  } catch {
    return { status: "unknown", asset: "USDC.e", chain: TEMPO_CAIP2 };
  }
}

// ---- pay one MPP seller over tempo/charge ----------------------------------
/**
 * Pay one MPP (tempo/charge) endpoint from the Tempo spending wallet and
 * return { result, quote, receipt } - the same shape payX402 returns, so the
 * router's receipt code is chain-agnostic.
 *
 * `createCredential(response402)` is injectable for tests (defaults to a real
 * mppx client bound to the spending wallet); `proof` is injectable too.
 */
export async function payTempo(url, {
  maxAtomic, method = "POST", body, headers = {}, timeoutMs = 20000, maxBytes = DEFAULT_MAX_BYTES,
  createCredential = null, proof = tempoInboundEvidence, minSettled = tempoMinSettled(), minPayers = tempoMinPayers(),
  memoizeDelivery = false, slug = null,
  // The router's caller, as route-execute keys its spend: one payer's same
  // request failing again is one delivery strike until it repeats
  // (noteSellerDeliveryFailure).
  payer = null,
  // After an error answer to the paid request, how long the chain may be
  // waited on to prove the credential expired unused (0: not read, and the
  // failure stays committed). route-execute passes its refusal budget, which
  // runs from this call's start: the time the purchase itself takes comes
  // out of it. `refusalHead` reads the chain head the log window starts at.
  refusalMaxWaitMs = 0, refusalProof = tempoCredentialVerdict, refusalHead = tempoHeadNumber,
  // The moment past which the caller's own buyer can no longer settle (an
  // EVM buyer routed here; route-execute hands it in). Checked right before
  // signing, so a refusal there has signed nothing.
  signBy = null,
  // Called once the credential is signed and checked, before it is sent: it
  // records the purchase as our own and may return a function that takes
  // the record back, called only when the payment provably moved nothing
  // (the payX402 rule).
  onSigned = recordSignedPurchase,
  // The index's seller key this purchase was routed to: the delivery memo is
  // written under it (deliveryMemoSeller), else under the paid URL's origin.
  sellerKey = null,
  // The caller's last word before signing, the payX402 `admit`.
  admit = null,
} = {}) {
  assertSigningAllowed("a Tempo payment");
  // Never a seller the router lists and never buys from (src/router-listed-only.js).
  assertRouterBuysFrom(url);
  const refusalWaitEndAt = Date.now() + Math.max(0, Number(refusalMaxWaitMs) || 0);
  if (maxAtomic == null) throw bad("payTempo requires maxAtomic (the margin-guard ceiling)", 500);
  if (!tempoBuyerConfigured() && !createCredential) throw bad("Tempo spending wallet not configured on this server", 409);
  // ONE deadline for the whole purchase: each step gets what is left of
  // timeoutMs, so the steps together cannot outlive the caller's budget.
  const deadlineAt = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const leftMs = () => deadlineAt - Date.now();
  const withinDeadline = (p, what) => {
    let timer;
    const stop = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} ran past the deadline`)), Math.max(0, leftMs())); });
    return Promise.race([p, stop]).finally(() => clearTimeout(timer));
  };
  const guarded = buyerAddressGuardOn();
  if (guarded) await assertPublicUrl(url);
  const init = (extra = {}) => ({
    method,
    // Same identification as the x402 buyer, for the same reason: this path is
    // a bare fetch, so without it a Tempo purchase reaches the seller as `node`.
    // `extra` stays last - it carries the payment credential.
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
      "user-agent": ROUTER_UA,
      "x-agent402-via": "router",
      ...extra,
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(Math.max(1, leftMs())),
    // Pin the resolved address on every hop (the one-shot assertPublicUrl above is
    // TOCTOU-rebindable), exactly as src/x402-buyer.js does. No call option
    // skips it; only a suite's process-wide test switch does.
    dispatcher: guarded ? ssrfDispatcher : unguardedDispatcher,
  });
  // 1. Bare request -> the seller's live 402 (their quote is the truth, the
  //    registry price is a hint).
  noteHostRequest(url, "router-buy");
  const bare = await fetch(url, init());
  if (bare.status === 200) return { result: await readCapped(bare, maxBytes), quote: null, receipt: null };
  if (bare.status !== 402 && bare.status !== 401) throw bad(`Seller answered HTTP ${bare.status} to the unpaid request`, 502);
  const www = bare.headers.get("www-authenticate");
  if (!www) throw bad("Seller returned no WWW-Authenticate: Payment challenge", 502);
  const { Challenge } = await import("mppx");
  let challenges;
  try { challenges = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": www })); } catch { throw bad("Seller's MPP challenge did not parse", 502); }
  const ch = pickTempoChallenge(challenges);
  if (!ch) throw bad(`Seller offers no tempo/charge method (offered: ${challenges.slice(0, 5).map((c) => `${plainName(c.method) || "other"}/${plainName(c.intent) || "other"}`).join(", ") || "none"})`, 409);
  const req = ch.request || {};
  // 2. ASSET PIN + chain + margin guard, all before any signing.
  if (String(req.currency || "").toLowerCase() !== TEMPO_USDC_LC) throw bad(`Seller quotes ${plainAddress(req.currency) || "another currency"} - this wallet pays only USDC.e on Tempo`, 409);
  const chainId = req.methodDetails?.chainId;
  if (chainId !== undefined && Number(chainId) !== TEMPO_CHAIN_ID) throw bad(`Seller's challenge targets chain ${Number.isSafeInteger(Number(chainId)) ? Number(chainId) : "another chain"}, not Tempo mainnet (${TEMPO_CHAIN_ID})`, 409);
  let quotedAtomic;
  try { quotedAtomic = BigInt(String(req.amount)); } catch { throw bad("Seller's challenge amount is not an integer base-units string", 502); }
  if (!(quotedAtomic > 0n)) throw bad("Seller quoted a zero amount", 502);
  if (quotedAtomic > BigInt(maxAtomic)) throw bad(`Seller's live quote (${Number(quotedAtomic) / 1e6} USDC) exceeds this call's ceiling (${Number(maxAtomic) / 1e6})`, 409);
  const recipient = String(req.recipient || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) throw bad("Seller's challenge names no valid recipient", 502);
  // 3. SANCTIONS SCREEN on the recipient this credential would pay, the same
  //    gate payX402 applies (src/tools/sanctions-kit.js): 403 when it is
  //    listed, 503 when no list is held (an unscreened payout is never made),
  //    both before anything is signed. A Tempo address is an EVM address,
  //    compared lowercased.
  // Never one of our own wallets.
  await assertNotOwnPayout(recipient);
  await assertPayoutScreened(recipient, { label: recipient.toLowerCase() });
  // A charge may name split recipients that the payment also pays. Only the
  // primary recipient is screened and proven, so a challenge with any split
  // is refused before anything is signed.
  const splits = req.methodDetails?.splits;
  if (splits !== undefined && splits !== null && !(Array.isArray(splits) && splits.length === 0)) throw bad("Seller's challenge splits the payment across other recipients, which this wallet does not pay; nothing was signed", 409);
  const detailsRefused = methodDetailsRefusal(req);
  if (detailsRefused) throw bad(detailsRefused, 409);
  // 4. PROVEN-SELLER GATE (fail closed).
  let inbound;
  let inboundPayers;
  try {
    const ev = await withinDeadline(Promise.resolve().then(() => proof(recipient)), "the settlement history read");
    // A proof may answer a bare count (the older interface) or { count, payers }.
    if (ev && typeof ev === "object") { inbound = Number(ev.count) || 0; inboundPayers = ev.payers; }
    else inbound = ev;
  } catch (e) { throw bad(`Cannot verify seller settlement history on Tempo (${String(e?.message || e).slice(0, 80)}) - refusing to spend`, 503); }
  if (inbound < minSettled) throw bad(`Seller recipient ${recipient.slice(0, 8)}… has ${inbound} recent inbound USDC transfers on Tempo (floor ${minSettled}) - not routable yet`, 409);
  // THE SAME TRANSFERS FROM TWO WALLETS ARE NOT A MARKET (2026-09-28). The
  // count alone was cheap to reach from one or two wallets the seller holds;
  // the Base floor has required distinct payers since it existed. A proof that
  // names no payer figure (a primed count from an older read) is judged on
  // the count, as before.
  if (Number.isFinite(inboundPayers) && inboundPayers < minPayers) throw bad(`Seller recipient ${recipient.slice(0, 8)}… has ${inboundPayers} distinct recent payers on Tempo (floor ${minPayers}) - not routable yet`, 409);
  // 5. Sign a credential (validBefore = now + 25s in mppx) and send it at once.
  //    Not minted when too little time is left for the seller to answer: an
  //    unsent pull credential moves nothing, a sent one may.
  if (leftMs() < MIN_MINT_MS) throw bad("Too little of this call's time budget is left to pay the seller; nothing was signed", 504);
  if (Number.isFinite(signBy) && Date.now() > signBy) throw bad("Too little of the buyer's payment authorization is left to pay this seller and still settle. Nothing was signed.", 504);
  if (typeof admit === "function") await admit({ usd: Number(quotedAtomic) / 1e6, payTo: recipient });
  // The chain head, read before the credential is sent, starts the window a
  // refusal is later read over: the credential cannot be in any block up to
  // it. It runs beside the signing and is awaited before the send;
  // unreadable leaves no start, and a refusal then stays committed.
  const headRead = Number(refusalMaxWaitMs) > 0
    ? withinDeadline(Promise.resolve().then(() => refusalHead()), "the chain head read").then((n) => (Number.isInteger(n) && n >= 0 ? n : null), () => null)
    : Promise.resolve(null);
  const mint = createCredential || (await defaultCredentialFactory(recipient));
  let credential;
  try { credential = await withinDeadline(Promise.resolve().then(() => mint(new Response(null, { status: 402, headers: { "WWW-Authenticate": Challenge.serialize(ch) } }))), "credential signing"); }
  catch (e) {
    const why = String(e?.message || e);
    if (/does not support pull mode/i.test(why)) throw bad("Seller accepts only push-mode Tempo payment, which this wallet does not send; nothing was signed", 409);
    throw bad(`Could not create an MPP credential (${why.slice(0, 120)}); nothing was sent`, 502);
  }
  if (typeof credential !== "string" || !/^Payment\s/i.test(credential)) throw bad("Could not create an MPP credential", 502);
  // The credential must move exactly the capped quote to the checked
  // recipient; anything else is refused here, before it leaves this process.
  const carried = await credentialPaymentRefusal(credential, { amountAtomic: quotedAtomic, recipient });
  if (carried) {
    const e = bad(`The signed credential does not match the checked payment (${carried}); refusing to pay. Nothing was sent.`, 502);
    e.refused = true;
    throw e;
  }
  // Our own purchase, recorded as it is signed, under the recipient the
  // credential pays (src/router-purchases.js). Bookkeeping never stops a payment.
  let retractOwnPurchase = null;
  if (typeof onSigned === "function") {
    try {
      const undo = onSigned({ url, payTo: recipient, chain: "tempo", amountAtomic: String(quotedAtomic), asset: req.currency || null });
      if (typeof undo === "function") retractOwnPurchase = undo;
    } catch { /* best effort */ }
  }
  const takeBack = () => { if (retractOwnPurchase) { try { retractOwnPurchase(); } catch { /* best effort */ } retractOwnPurchase = null; } };
  const startBlock = await headRead;
  // A pull credential moves nothing until the seller submits it, so when
  // signing used up the budget the request is not sent at all.
  if (leftMs() < MIN_MINT_MS) { takeBack(); throw bad("Too little of this call's time budget is left to wait for the seller; the payment was not sent", 504); }
  // From here the credential has been handed to the seller, and nothing on
  // this rail can prove afterwards that it was not broadcast: every failure
  // below is stamped `committed`, with the amount the credential carries
  // (`signedUsd`), so a caller keeps that spend booked against the wallet
  // (route-execute) instead of treating it as nothing spent. The one
  // exception is an error answer the chain proves unpaid (below).
  let committed = true;
  // The payX402 `chargeShown`: a receipt seen. A transfer read here is our
  // wallet's to anyone, so it is asked again for this recipient alone, later.
  let chargeShown = false;
  const laterCharge = Object.assign(() => tempoPaymentCharged(credential, { recipient, fromBlock: startBlock }), {
    notBefore: ((await credentialExpiry(credential))?.validBefore || 0) * 1000 + 5_000,
  });
  try {
    const sentAt = Date.now();
    noteHostRequest(url, "router-buy");
    const paid = await fetch(url, init({ Authorization: credential }));
    // The request a delivery strike is about, and whether a 500's body names
    // that request as the problem (x402-buyer.js): read only on a failure the
    // chain proves uncharged; a charged one strikes whatever the body says.
    const deliveryInput = deliveryInputKey(method, url, body);
    let inputFault = false;
    if (memoizeDelivery && paid.status === 500) {
      try { inputFault = deliveryFailureIsInputFault(paid.status, await readTextCapped(paid, 4096)); } catch { inputFault = false; }
    }
    // A redirect on the paid leg is never followed off the validated host
    // (the payX402 rule): the answer is not delivered, and the credential is
    // already out, so the catch below stamps the throw committed.
    if (paid.status >= 300 && paid.status < 400) throw bad("Seller returned a redirect - refusing to follow off the validated host", 502);
    const receiptHdr = paid.headers.get("payment-receipt");
    if (receiptHdr) chargeShown = true;
    // AN ERROR ANSWER IS NOT PROOF EITHER WAY. A stock mppx seller settles
    // before its handler runs, so a 4xx/5xx with no receipt may follow a
    // payment; a seller that checks the body first answers the same status
    // with nothing taken. Only the chain tells them apart: once its head has
    // reached the credential's validBefore, no USDC.e Transfer from our
    // signer since signing means the credential can never move money. Read
    // only when the caller gave a wait budget, and only for what is left of
    // it after the purchase so far; no verdict keeps the failure committed,
    // exactly as before.
    const refusalWaitMs = refusalWaitEndAt - Date.now();
    if (paid.status >= 400 && !receiptHdr && refusalWaitMs > 0 && startBlock != null) {
      let verdict = null;
      try { verdict = await refusalProof(credential, { fromBlock: startBlock, maxWaitMs: refusalWaitMs }); } catch { verdict = null; }
      if (verdict && verdict.used === false && verdict.expired === true) {
        committed = false;
        const where = (() => { try { return new URL(url).host; } catch { return "seller"; } })();
        // A 5xx is still the seller's backend failing on the router's
        // purchase, so it is a strike in the delivery memo (the router skips a
        // seller there after two), as it was before the chain read. Nothing
        // moved, so no outbound or spend row is written for it.
        const struck = memoizeDelivery && paid.status >= 500 && !inputFault;
        if (struck) noteSellerDeliveryFailure(deliveryMemoSeller(url, sellerKey), "tempo", { status: paid.status, ms: Date.now() - sentAt, input: deliveryInput, payer, url, method });
        console.warn(`[tempo-buyer] ${where} answered HTTP ${paid.status} to the paid request and the chain shows the credential expired unused - not charged${struck ? ", noted as failing to deliver on tempo" : ""}`);
        const e = bad(paid.status === 402 || paid.status === 401
          ? `Seller refused the payment (HTTP ${paid.status}); the credential expired unused, so the seller was paid nothing`
          : `Seller refused the request before taking payment (HTTP ${paid.status}); the credential expired unused, so the seller was paid nothing`, 502);
        e.refused = true;
        throw e;
      }
    }
    // DELIVERY MEMO, the payX402 rule on this rail (2026-09-28). Only the
    // router's own purchase writes it (memoizeDelivery, default false). Two
    // shapes are a failure to deliver: a 5xx with no receipt (the seller's
    // backend failed after our credential reached it), and ANY >= 400 that
    // carries a Payment-Receipt (the seller says it took the payment and still
    // answered with an error). A 402/401/4xx with no receipt is the seller
    // answering the request, which proves nothing about a charge on this rail
    // and is not recorded. A charged 400/413/415/422 is not recorded either:
    // a stock mppx seller settles BEFORE its handler, route-execute forwards
    // the caller's params as the body, and striking there would let anyone
    // bench an honest seller with two malformed bodies (isCallerInputStatus).
    // Two strikes inside the TTL before it steers anything (x402-buyer.js).
    const chargedFailure = paid.status >= 400 && (paid.status >= 500 || (receiptHdr && !isCallerInputStatus(paid.status)));
    const sellerOrigin = (() => { try { return new URL(url).origin; } catch { return null; } })();
    // The outbound ledger (src/outbound-ledger.js) records the payment the
    // same way payX402 does: the money left on this rail too, delivered or not.
    const ledger = (result, tx) => recordOutbound({ chain: "tempo", payTo: recipient, amountAtomic: quotedAtomic, asset: req.currency || null, usd: Number(quotedAtomic) / 1e6, slug: slug || null, origin: sellerOrigin, result, tx });
    if (chargedFailure) ledger("undelivered", null);
    // A 500 naming the request goes unstruck only when the chain proved it
    // uncharged (above); here we may have paid, so it strikes.
    if (memoizeDelivery && chargedFailure) noteSellerDeliveryFailure(deliveryMemoSeller(url, sellerKey), "tempo", { status: paid.status, ms: Date.now() - sentAt, input: deliveryInput, payer, url, method });
    if (paid.status === 402 || paid.status === 401) throw bad(`Seller rejected the paid retry (HTTP ${paid.status})`, 502);
    // A receipt on the error is the seller saying it took the payment; with
    // none, the chain read above could not rule a payment out.
    if (paid.status >= 400) throw bad(receiptHdr ? `Seller failed after payment (HTTP ${paid.status})` : `Seller failed after the payment was sent (HTTP ${paid.status}); it may have been charged`, 502);
    let reference = null;
    if (receiptHdr) {
      try { const { readReceipt } = await import("./mpp-credential.js"); reference = readReceipt(receiptHdr)?.reference || null; } catch { /* best-effort */ }
    }
    // A settled delivery (a receipt with a reference) clears the memo, the
    // payX402 rule: a bare 200 proves the route answers, not that it takes
    // payment and delivers.
    if (memoizeDelivery && reference) { clearSellerDeliveryFailure(deliveryMemoSeller(url, sellerKey), "tempo"); noteSellerDeliveryOutcome(deliveryMemoSeller(url, sellerKey), { ok: true, url, method }); }
    recordUpstreamSpend("tempo-buyer", Number(quotedAtomic) / 1e6);
    ledger("delivered", reference);
    // A paid 200 is relayed even when its body cannot be read: the payment
    // went through, so this never throws (the x402 readAfterSpend rule).
    let result;
    try { result = await readCapped(paid, maxBytes); } catch { result = markNotSellerBody({ relayError: "upstream body unreadable" }, { kind: "unreadable" }); }
    return {
      result,
      quote: { atomic: String(quotedAtomic), usd: Number(quotedAtomic) / 1e6, network: TEMPO_CAIP2 },
      receipt: { transaction: reference, network: TEMPO_CAIP2, wire: "mpp" },
      // The recipient the signed credential pays, for the caller's own records.
      paidTo: recipient,
    };
  } catch (err) {
    const e = err && typeof err === "object" ? err : bad(String(err), 502);
    e.committed = committed;
    e.chargeShown = chargeShown;
    Object.defineProperty(e, "laterCharge", { value: laterCharge, enumerable: false, configurable: true });
    e.paidTo = recipient;
    // The chain proved the credential unused: nothing was bought.
    if (!committed) takeBack();
    // The credential carries the quote and nothing more: the most it moves.
    if (committed) e.signedUsd = Number(quotedAtomic) / 1e6;
    throw e;
  }
}

async function defaultCredentialFactory(recipient) {
  const acct = await account();
  if (!acct) throw bad("Tempo spending wallet not configured on this server", 409);
  const { Mppx, tempo } = await import("mppx/client");
  // Pull only: a push credential is a transaction we broadcast ourselves
  // before the seller answers, so a push-only challenge is refused unsigned.
  const client = Mppx.create({ methods: [tempo.charge({ account: acct, mode: "pull", ...(recipient ? { expectedRecipients: [recipient] } : {}) })], polyfill: false });
  return (res402) => client.createCredential(res402);
}

// Streams and stops at `maxBytes` (src/capped-body.js), so a seller's body is
// never held in full. `sha256` is over the bytes read; `truncated` says when
// that is a prefix.
async function readCapped(res, maxBytes) {
  const { bytes: buf, truncated } = await readBytesCapped(res, maxBytes);
  const text = decodeUtf8(buf);
  const ct = res.headers.get("content-type") || "";
  // A cut body is a prefix: one that still parses is not what the seller sent
  // either, so it is marked like the x402 reader's (never read as a seller body).
  if (/json/i.test(ct)) {
    try {
      const j = JSON.parse(text);
      return truncated ? (j && typeof j === "object" && !Array.isArray(j) ? markNotSellerBody({ ...j, _truncated: true }) : markNotSellerBody({ value: j, _truncated: true }, { wrapped: true })) : j;
    } catch { /* fall through */ }
  }
  // Not JSON: this object is our own reading of the bytes, cut or whole, never
  // the seller's body, so no path the seller promised is met by its keys.
  return markNotSellerBody({ text, truncated, contentType: ct, sha256: createHash("sha256").update(buf).digest("hex") }, { kind: "text" });
}
