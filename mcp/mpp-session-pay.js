// MPP sessions for pay.fetch (./pay-any.js): the `session` intent on Tempo
// (method "tempo", intent "session"), paid from the local EVM wallet through
// the pinned mppx session client.
//
// A session opens a channel in the canonical TIP-1034 escrow with a deposit
// whose payee is the seller, then pays each call with a signed voucher (a
// cumulative total, never a transaction), and closes: the seller collects what
// the vouchers it served add up to and the escrow returns the rest to this
// wallet. The opening transaction is signed here and sent by the seller.
//
// This module reads and checks; pay-any.js holds the caps and the channels.
//   - sessionOption: a challenge this wallet pays (USDC.e on Tempo mainnet,
//     the canonical escrow, a recipient, a positive per-call amount, a request
//     unit, no fee sponsorship and no configurable vouchers), priced.
//   - credentialProblem: every credential is decoded before it leaves the
//     process and held to the one action planned: an open whose transaction
//     deposits at most the amount reserved, to the seller, in USDC.e, through
//     the escrow, and whose first voucher is at most one call; a voucher that
//     raises the total by at most one call; a close at the total served. A
//     top-up is never sent.
//   - sessionClient: one mppx session method per seller origin, its deposit
//     capped, its recipient, currency, chain and escrow pinned.
//
// Every value read here is a number, an address or an identifier of a fixed
// shape; no text the seller wrote is passed on.
import { TEMPO_CHAIN_ID, TEMPO_CAIP2, TEMPO_USDC } from "./mpp-pay.js";

export const SESSION_DECIMALS = 6;
/** The environment variable naming the Tempo JSON-RPC a session open is built against. */
export const TEMPO_RPC_ENV = "AGENT402_TEMPO_RPC_URL";
/** How pay.fetch uses a session offer: "only" (the default: a session is opened
 *  only when the 402 offers nothing else this wallet pays, and an open channel
 *  to the seller is reused), "prefer" (opened whenever offered) or "off". */
export const SESSION_MODE_ENV = "AGENT402_OUTSIDE_SESSIONS";
/** A channel is reused for at most this long after it opened, then closed. */
export const SESSION_LIFETIME_MS = 30 * 60_000;
/** A channel with no call for this long is closed. */
export const SESSION_IDLE_MS = 5 * 60_000;
/** Calls a deposit is sized for when the seller suggests none. */
export const DEFAULT_DEPOSIT_CALLS = 10;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const INTEGER = /^[0-9]{1,30}$/;
const lower = (s) => String(s || "").toLowerCase();

/** The session mode from the environment ("only", "prefer" or "off"). */
export function sessionMode(env = process.env) {
  const v = lower(String(env[SESSION_MODE_ENV] ?? "").trim());
  return v === "prefer" || v === "off" ? v : "only";
}

let escrowAddress = null;
/** The canonical channel escrow, from the pinned mppx. */
export async function canonicalEscrow() {
  if (!escrowAddress) { const { Session } = await import("mppx/tempo"); escrowAddress = Session.Precompile.Constants.tip20ChannelEscrow; }
  return escrowAddress;
}

/** True when a challenge asks for a session. */
export const isSessionChallenge = (c) => String(c?.method || "") === "tempo" && String(c?.intent || "") === "session";

/** Why this wallet does not pay a session challenge, or null when it does. */
export function sessionChallengeProblem(c, escrow) {
  const r = c?.request || {};
  const d = r.methodDetails && typeof r.methodDetails === "object" ? r.methodDetails : {};
  if (lower(r.currency) !== lower(TEMPO_USDC)) return "it is not in USDC.e";
  const chainId = d.chainId ?? r.chainId;
  if (chainId !== undefined && Number(chainId) !== TEMPO_CHAIN_ID) return "it is not on Tempo mainnet";
  if (!ADDRESS.test(String(r.recipient || ""))) return "it names no valid recipient";
  if (!INTEGER.test(String(r.amount ?? "")) || !(BigInt(String(r.amount)) > 0n)) return "its per-call amount is not a positive integer";
  if (lower(d.escrowContract ?? r.escrowContract) !== lower(escrow)) return "it names an escrow other than the canonical channel escrow";
  if (r.unitType !== undefined && r.unitType !== "request") return "it is not priced per request";
  if (d.feePayer || r.feePayer) return "it asks for fee sponsorship";
  if (d.configurableVouchers || r.configurableVouchers) return "it asks for configurable-account vouchers";
  if (r.suggestedDeposit !== undefined && !INTEGER.test(String(r.suggestedDeposit))) return "its suggested deposit is not an integer";
  return null;
}

/** A session challenge priced: { kind: "session", challenge, amount (per call,
 *  base units), usd (per call), payTo, caip, suggestedRaw } or null. */
export function sessionOption(c, escrow) {
  if (!isSessionChallenge(c) || sessionChallengeProblem(c, escrow)) return null;
  const amount = String(c.request.amount);
  const suggested = c.request.suggestedDeposit !== undefined ? BigInt(String(c.request.suggestedDeposit)) : null;
  return { kind: "session", challenge: c, amount, usd: toUsd(BigInt(amount)), payTo: c.request.recipient, caip: TEMPO_CAIP2, suggestedRaw: suggested };
}

export const toUsd = (raw) => Number(raw) / 10 ** SESSION_DECIMALS;
export const toRaw = (usd) => BigInt(Math.floor(Number(usd) * 10 ** SESSION_DECIMALS + 1e-6));

/** The deposit to open with, in base units: the seller's suggestion, or
 *  DEFAULT_DEPOSIT_CALLS calls, never above `maxRaw` (what the caps leave);
 *  null when that leaves less than one call. */
export function depositFor(option, maxRaw) {
  const price = BigInt(option.amount);
  const target = option.suggestedRaw && option.suggestedRaw >= price ? option.suggestedRaw : price * BigInt(DEFAULT_DEPOSIT_CALLS);
  const dep = target < maxRaw ? target : maxRaw;
  return dep >= price ? dep : null;
}

/** One mppx session method for one seller origin: deposit capped at
 *  `maxDepositRaw`, recipient, currency, chain and escrow pinned. Channel
 *  state lives in the method's own store, so a later call on the same origin
 *  signs a voucher on the open channel. */
export async function sessionClient({ account, rpcUrl, recipient, maxDepositRaw, maxAtomicRaw, escrow }) {
  const { Session } = await import("mppx/tempo");
  const { createClient, http } = await import("viem");
  const { tempo } = await import("viem/chains");
  const url = rpcUrl || tempo.rpcUrls.default.http[0];
  const client = createClient({ account, chain: tempo, transport: http(url) });
  let entry = null;
  const method = Session.Client.session({
    account,
    getClient: async () => client,
    maxDeposit: (toUsd(maxDepositRaw)).toFixed(SESSION_DECIMALS),
    decimals: SESSION_DECIMALS,
    currencies: [TEMPO_USDC],
    expectedRecipients: [recipient],
    maxAtomicAmount: String(maxAtomicRaw),
    escrow,
    allowedChainIds: [TEMPO_CHAIN_ID],
    onChannelUpdate: (e) => { entry = e; },
  });
  return {
    method,
    entry: () => entry,
    credential: (challenge, context) => method.createCredential({ challenge, context }),
  };
}

/** The escrow's state of a channel, read from the chain: { settled, deposit }
 *  in base units, or null when it cannot be read. A channel the escrow has
 *  closed holds no deposit. */
export async function readChannelState({ rpcUrl, channelId, escrow }) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(channelId || ""))) return null;
  try {
    const { Session } = await import("mppx/tempo");
    const { createClient, http } = await import("viem");
    const { tempo } = await import("viem/chains");
    const client = createClient({ chain: tempo, transport: http(rpcUrl || tempo.rpcUrls.default.http[0], { timeout: 10_000, retryCount: 1 }) });
    const st = await Session.Precompile.Chain.getChannelState(client, channelId, escrow);
    return { settled: BigInt(st.settled), deposit: BigInt(st.deposit) };
  } catch { return null; }
}

/** Why a session credential does not do exactly what was planned, or null.
 *  `plan`: { action: "open", depositRaw, priceRaw, recipient, escrow } |
 *  { action: "voucher", channelId, fromRaw, priceRaw } |
 *  { action: "close", channelId, cumulativeRaw }. */
export async function credentialProblem(credential, plan) {
  let payload;
  try {
    const { Credential } = await import("mppx");
    payload = Credential.deserialize(String(credential)).payload;
  } catch { return "the session credential does not decode"; }
  if (!payload || typeof payload !== "object") return "the session credential carries no payload";
  if (payload.action !== plan.action) return `the session credential is a ${String(payload.action).slice(0, 20)}, not the ${plan.action} planned`;
  const cumulative = INTEGER.test(String(payload.cumulativeAmount ?? "")) ? BigInt(String(payload.cumulativeAmount)) : null;
  if (plan.action === "voucher") {
    if (lower(payload.channelId) !== lower(plan.channelId)) return "the voucher names another channel";
    if (cumulative == null || cumulative <= plan.fromRaw || cumulative - plan.fromRaw > plan.priceRaw) return "the voucher raises the total by more than one call";
    return null;
  }
  if (plan.action === "close") {
    if (lower(payload.channelId) !== lower(plan.channelId)) return "the close names another channel";
    if (cumulative == null || cumulative !== plan.cumulativeRaw) return "the close names another total than the calls served";
    return null;
  }
  // open: the first voucher is at most one call, and the transaction deposits
  // at most the amount reserved, to the seller, in USDC.e, through the escrow.
  if (cumulative == null || cumulative > plan.priceRaw) return "the opening voucher is more than one call";
  let tx;
  try {
    const { Transaction } = await import("viem/tempo");
    tx = Transaction.deserialize(String(payload.transaction));
  } catch { return "the opening transaction does not decode"; }
  const calls = Array.isArray(tx?.calls) && tx.calls.length ? tx.calls : [{ to: tx?.to, data: tx?.data, value: tx?.value }];
  const { decodeFunctionData, erc20Abi } = await import("viem");
  const { Session } = await import("mppx/tempo");
  let opens = 0;
  for (const call of calls) {
    try { if (call.value !== undefined && call.value !== null && BigInt(call.value) !== 0n) return "the opening transaction carries native value"; } catch { return "the opening transaction carries an unreadable value"; }
    if (lower(call.to) === lower(plan.escrow)) {
      let fn;
      try { fn = decodeFunctionData({ abi: Session.Precompile.escrowAbi, data: call.data || "0x" }); } catch { return "the opening transaction's escrow call does not decode"; }
      if (fn.functionName !== "open") return `the opening transaction calls ${String(fn.functionName).slice(0, 20)} on the escrow`;
      const [payee, , token, deposit] = fn.args || [];
      if (lower(payee) !== lower(plan.recipient)) return "the opening transaction pays another payee than the seller checked";
      if (lower(token) !== lower(TEMPO_USDC)) return "the opening transaction deposits another token than USDC.e";
      if (typeof deposit !== "bigint" || deposit <= 0n || deposit > plan.depositRaw) return "the opening transaction deposits more than the amount reserved";
      opens++;
    } else if (lower(call.to) === lower(TEMPO_USDC)) {
      let fn;
      try { fn = decodeFunctionData({ abi: erc20Abi, data: call.data || "0x" }); } catch { return "the opening transaction's token call does not decode"; }
      if (fn.functionName !== "approve" || lower(fn.args?.[0]) !== lower(plan.escrow) || !(fn.args?.[1] <= plan.depositRaw)) return "the opening transaction moves USDC.e other than an approval of the deposit to the escrow";
    } else return "the opening transaction calls a contract other than the escrow and USDC.e";
  }
  if (opens !== 1) return "the opening transaction does not open exactly one channel";
  return null;
}
