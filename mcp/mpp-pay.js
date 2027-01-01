// MPP challenges for pay.fetch (./pay-any.js): which MPP offer in a 402 this
// computer can pay, at what price, and a check of the credential before it
// leaves the process.
//
//   tempo/charge   paid from the local EVM wallet (AGENT_KEY or the stored key;
//                  Tempo is secp256k1) on Tempo mainnet only, in one of the
//                  dollar tokens in TEMPO_CHARGE_TOKENS (USDC.e, pathUSD, OUSD),
//                  through the pinned mppx client in pull mode: the seller
//                  broadcasts the signed transfer. The price is the challenge's
//                  integer amount read at that token's own decimals from the
//                  table (never decimals the seller writes); a token not in
//                  the table cannot be priced and is not paid, nor is another
//                  chain, split recipients or a method detail this module
//                  does not know.
//   stripe/charge  paid by card only through the user's own Link session, and
//                  only when the user turned that on (./link-pay.js): an integer
//                  amount of US cents, currency usd, the seller's Stripe profile
//                  in methodDetails.networkId.
//   tempo/session  paid through ./mpp-session-pay.js: a channel opened with a
//                  deposit the caps hold, a voucher per call, and a close.
//
// Every value read here is a number, an address or an identifier of a fixed
// shape; no text the seller wrote is passed on.
import { minOf } from "./spread-safe.js";
import { shownTransaction } from "./seller-words.js";

export const TEMPO_CHAIN_ID = 4217;
export const TEMPO_CAIP2 = "eip155:4217";
/** USDC.e on Tempo mainnet (6 decimals): the token a session is paid in, and the first a charge is. */
export const TEMPO_USDC = "0x20C000000000000000000000b9537d11c60E8b50";
export const TEMPO_PATHUSD = "0x20c0000000000000000000000000000000000000";
export const TEMPO_OUSD = "0x20c0000000000000000000006a37DA5C996874BE";
/** The Tempo dollar tokens a charge is paid in, each counted at face: the
 *  tokens the Agent402 server names (its src/tempo-currencies.js; the parent
 *  repo's scripts/test-known-assets.js holds the two lists equal), with the
 *  decimals each token's own decimals() answers on Tempo mainnet. A charge in
 *  any other token cannot be priced, so it is not paid. The order is the one
 *  a seller's equal-priced offers are tried in when balances cannot be read. */
export const TEMPO_CHARGE_TOKENS = Object.freeze([
  Object.freeze({ address: TEMPO_USDC, symbol: "USDC.e", decimals: 6 }),
  Object.freeze({ address: TEMPO_PATHUSD, symbol: "pathUSD", decimals: 6 }),
  Object.freeze({ address: TEMPO_OUSD, symbol: "OUSD", decimals: 6 }),
]);
/** The same tokens as addresses. */
export const TEMPO_DOLLAR_TOKENS = Object.freeze(TEMPO_CHARGE_TOKENS.map((t) => t.address));
/** "USDC.e, pathUSD or OUSD": the tokens a charge is paid in, for a message. */
export const TEMPO_CHARGE_TOKEN_PHRASE = TEMPO_CHARGE_TOKENS.map((t) => t.symbol).join(", ").replace(/, ([^,]*)$/, " or $1");
/** The table's entry for a token address (any case), or null. */
export function tempoChargeToken(currency) {
  const a = String(currency || "").toLowerCase();
  return TEMPO_CHARGE_TOKENS.find((t) => t.address.toLowerCase() === a) || null;
}
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** The network a card payment is logged under. */
export const CARD_NETWORK = "stripe";

// The tempo method details this wallet has vetted, and nothing else (the
// server-side Tempo buyer's list, src/tempo-buyer.js): a detail not listed
// may change what is paid, so a challenge carrying one is not paid.
const VETTED_METHOD_DETAILS = new Set(["chainId", "feePayer", "splits", "supportedModes", "memo", "machineTokenEnabled"]);
const PROFILE_SHAPE = /^[A-Za-z0-9_]{1,64}$/;
const INTEGER = /^[0-9]{1,18}$/;

/** The MPP challenges in a 402's WWW-Authenticate header, parsed by the pinned
 *  mppx; [] when there is none or it does not parse. */
export async function readMppChallenges(res) {
  const www = res?.headers?.get?.("www-authenticate");
  if (!www || !/(^|,)\s*payment\b/i.test(String(www))) return [];
  try {
    const { Challenge } = await import("mppx");
    const list = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": String(www) }));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

/** True when a challenge asks for a session (a channel deposit). */
export const isSession = (c) => String(c?.intent || "").toLowerCase() === "session";

/** Why a tempo charge cannot be paid by this wallet, or null when it can. */
export function tempoChargeProblem(c) {
  const req = c?.request || {};
  // The token is named by its address only when it has an address's shape: no other text of the seller's is passed on.
  if (!tempoChargeToken(req.currency)) return `it is in ${typeof req.currency === "string" && ADDRESS.test(req.currency) ? `the token ${req.currency.toLowerCase()}` : "a token with no readable address"}, which is not ${TEMPO_CHARGE_TOKEN_PHRASE}`;
  const chainId = req.methodDetails?.chainId;
  if (chainId !== undefined && Number(chainId) !== TEMPO_CHAIN_ID) return "it is not on Tempo mainnet";
  if (typeof req.recipient !== "string" || !ADDRESS.test(req.recipient)) return "it names no valid recipient";
  if (!INTEGER.test(String(req.amount ?? "")) || !(BigInt(String(req.amount)) > 0n)) return "its amount is not a positive integer";
  const md = req.methodDetails;
  if (md !== undefined && md !== null) {
    if (typeof md !== "object" || Array.isArray(md)) return "its method details do not read";
    if (Object.keys(md).some((k) => !VETTED_METHOD_DETAILS.has(k))) return "it carries a method detail this wallet does not know";
    if (md.machineTokenEnabled !== undefined && md.machineTokenEnabled !== false) return "it pays through another token";
    if (md.splits !== undefined && md.splits !== null && !(Array.isArray(md.splits) && md.splits.length === 0)) return "it splits the payment across other recipients";
    const modes = md.supportedModes;
    if (Array.isArray(modes) && !modes.includes("pull")) return "it takes only a payment this wallet would broadcast itself";
  }
  return null;
}

/** A tempo charge priced from the token table: { challenge, usd, amount, payTo, caip, currency, symbol } or null. */
export function tempoOption(c) {
  if (String(c?.method || "") !== "tempo" || String(c?.intent || "") !== "charge" || tempoChargeProblem(c)) return null;
  const token = tempoChargeToken(c.request.currency);
  const amount = String(c.request.amount);
  return { kind: "tempo", challenge: c, amount, usd: Number(BigInt(amount)) / 10 ** token.decimals, payTo: c.request.recipient, caip: TEMPO_CAIP2, currency: token.address, symbol: token.symbol };
}

/** The tokens of the cheapest tempo options, in table order, each once: what a balance read is asked about. */
export function cheapestTempoTokens(options) {
  const low = minOf(options.map((o) => o.usd));
  const at = new Set(options.filter((o) => o.usd === low).map((o) => o.currency.toLowerCase()));
  return TEMPO_CHARGE_TOKENS.map((t) => t.address).filter((a) => at.has(a.toLowerCase()));
}

/**
 * The tempo option to pay: the cheapest, and among equal prices the first, in
 * table order, whose token this wallet holds enough of. `balances` maps a
 * lower-case token address to the wallet's base units (a bigint), or is null
 * when they could not be read: then, and when no token covers the amount, the
 * first in table order is paid as before (USDC.e when the seller offers it).
 */
export function pickTempoOption(options, balances = null) {
  if (!options.length) return null;
  const rank = (o) => TEMPO_CHARGE_TOKENS.findIndex((t) => t.address === o.currency);
  const low = minOf(options.map((o) => o.usd));
  const cheapest = options.filter((o) => o.usd === low).sort((a, b) => rank(a) - rank(b));
  const has = (o) => { const b = balances?.[o.currency.toLowerCase()]; return typeof b === "bigint" && b >= BigInt(o.amount); };
  return cheapest.find(has) || cheapest[0];
}

/** A reader of this wallet's balances of the given Tempo tokens over JSON-RPC
 *  (a free read): { [lower-case token]: base units } or null when any read fails. */
export function tempoBalanceReader(address, { rpcUrl = null, fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  return async (tokens) => {
    try {
      const url = rpcUrl || (await import("viem/chains")).tempo.rpcUrls.default.http[0];
      const data = `0x70a08231${String(address).slice(2).toLowerCase().padStart(64, "0")}`; // balanceOf(address)
      const out = {};
      await Promise.all(tokens.map(async (token, i) => {
        const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "eth_call", params: [{ to: token, data }, "latest"] }), signal: AbortSignal.timeout(timeoutMs) });
        const body = await res.json();
        if (!res.ok || typeof body?.result !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(body.result)) throw new Error("no balance");
        out[String(token).toLowerCase()] = BigInt(body.result);
      }));
      return out;
    } catch { return null; }
  };
}

/** A stripe charge priced: { challenge, usd, amount (cents), payTo (profile), caip } or null. */
export function cardOption(c) {
  if (String(c?.method || "") !== "stripe" || String(c?.intent || "") !== "charge") return null;
  const req = c.request || {};
  if (String(req.currency || "").toLowerCase() !== "usd") return null;
  const amount = String(req.amount ?? "");
  if (!INTEGER.test(amount) || !(Number(amount) > 0)) return null;
  const profile = req.methodDetails?.networkId ?? req.networkId;
  if (typeof profile !== "string" || !PROFILE_SHAPE.test(profile)) return null;
  return { kind: "card", challenge: c, amount, usd: Number(amount) / 100, payTo: profile, caip: CARD_NETWORK };
}

/**
 * Why a signed tempo pull credential does not pay exactly what was checked,
 * or null when it does: on Tempo mainnet, one call, to the token that was
 * priced (`currency`, one of TEMPO_CHARGE_TOKENS), a transfer or transferWithMemo
 * of exactly `amount` to `recipient`, with no native value (the server-side
 * buyer's rule, src/tempo-buyer.js credentialPaymentRefusal).
 */
export async function tempoCredentialProblem(credential, { amount, recipient, currency }) {
  const token = tempoChargeToken(currency);
  if (!token) return "the token to pay in is not one this wallet prices";
  let tx;
  try {
    const { Credential } = await import("mppx");
    const payload = Credential.deserialize(String(credential)).payload;
    if (payload?.type !== "transaction" || typeof payload.signature !== "string") return "the credential is not a signed transaction";
    const { TxEnvelopeTempo } = await import("ox/tempo");
    tx = TxEnvelopeTempo.deserialize(payload.signature);
  } catch { return "the credential does not decode"; }
  if (Number(tx?.chainId) !== TEMPO_CHAIN_ID) return "the credential's transaction is for another chain than Tempo mainnet";
  const calls = Array.isArray(tx?.calls) ? tx.calls : [];
  if (calls.length !== 1) return `the credential carries ${calls.length} calls, not one transfer`;
  const [call] = calls;
  if (String(call?.to || "").toLowerCase() !== token.address.toLowerCase()) return `the credential's transfer is not in ${token.symbol}, the token that was priced`;
  try { if (call.value !== undefined && call.value !== null && BigInt(call.value) !== 0n) return "the credential's call carries native value"; } catch { return "the credential's call carries an unreadable value"; }
  let decoded;
  try {
    const { decodeFunctionData } = await import("viem");
    const { Abis } = await import("viem/tempo");
    decoded = decodeFunctionData({ abi: Abis.tip20, data: call.data || "0x" });
  } catch { return "the credential's call does not decode as a transfer"; }
  if (decoded.functionName !== "transfer" && decoded.functionName !== "transferWithMemo") return "the credential's call is not a transfer";
  const [to, moved] = decoded.args || [];
  if (String(to || "").toLowerCase() !== String(recipient || "").toLowerCase()) return "the credential pays another recipient than the one checked";
  if (typeof moved !== "bigint" || moved !== BigInt(amount)) return "the credential moves another amount than the one approved";
  return null;
}

/** A credential minter bound to the local EVM account, the pinned mppx client
 *  in pull mode, held to the one recipient, currency and amount checked. */
export async function tempoCredentialFactory(account) {
  const { Mppx, tempo } = await import("mppx/client");
  return async (challenge, { recipient, amount, currency }) => {
    const token = tempoChargeToken(currency);
    if (!token) throw new Error("the token to pay in is not one this wallet prices");
    const { Challenge } = await import("mppx");
    const client = Mppx.create({
      methods: [tempo.charge({ account, mode: "pull", allowedChainIds: [TEMPO_CHAIN_ID], expectedRecipients: [recipient], currencies: [token.address], maxAtomicAmount: String(amount) })],
      polyfill: false,
    });
    return client.createCredential(new Response(null, { status: 402, headers: { "WWW-Authenticate": Challenge.serialize(challenge) } }));
  };
}

/** The serialized challenge, for a credential minter. */
export async function serializeChallenge(c) {
  const { Challenge } = await import("mppx");
  return Challenge.serialize(c);
}

/** The settlement an MPP answer carries: { success, named, reference } or null.
 *  `named` says the receipt names a settlement at all, which a charge needs to
 *  count as settled; `reference` is that name when it is a transaction hash or
 *  a channel id (./seller-words.js shownTransaction), else null, for the log. */
export async function mppReceiptOf(res) {
  const raw = res?.headers?.get?.("payment-receipt");
  if (!raw) return null;
  try {
    const { Receipt } = await import("mppx");
    // The reader mppx keeps for received receipts: some sellers pad theirs.
    const r = Receipt.fromResponse(new Response(null, { headers: { "Payment-Receipt": String(raw).trim() } }));
    const named = typeof r?.reference === "string" && /^[A-Za-z0-9_:.-]{1,200}$/.test(r.reference);
    return { success: r?.status === "success", named, reference: shownTransaction(TEMPO_CAIP2, r?.reference) };
  } catch { return null; }
}
