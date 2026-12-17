// MPP challenges for pay.fetch (./pay-any.js): which MPP offer in a 402 this
// computer can pay, at what price, and a check of the credential before it
// leaves the process.
//
//   tempo/charge   paid from the local EVM wallet (AGENT_KEY or the stored key;
//                  Tempo is secp256k1) in USDC.e on Tempo mainnet only, through
//                  the pinned mppx client in pull mode: the seller broadcasts the
//                  signed transfer. The price is the challenge's integer amount
//                  read at USDC.e's own 6 decimals (never decimals the seller
//                  writes); any other currency, another chain, split recipients
//                  or a method detail this module does not know is not paid.
//   stripe/charge  paid by card only through the user's own Link session, and
//                  only when the user turned that on (./link-pay.js): an integer
//                  amount of US cents, currency usd, the seller's Stripe profile
//                  in methodDetails.networkId.
//   tempo/session  paid through ./mpp-session-pay.js: a channel opened with a
//                  deposit the caps hold, a voucher per call, and a close.
//
// Every value read here is a number, an address or an identifier of a fixed
// shape; no text the seller wrote is passed on.

export const TEMPO_CHAIN_ID = 4217;
export const TEMPO_CAIP2 = "eip155:4217";
/** USDC.e on Tempo mainnet (6 decimals): the one currency this wallet pays on Tempo. */
export const TEMPO_USDC = "0x20C000000000000000000000b9537d11c60E8b50";
const TEMPO_USDC_LC = TEMPO_USDC.toLowerCase();
const TEMPO_DECIMALS = 6;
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
  if (String(req.currency || "").toLowerCase() !== TEMPO_USDC_LC) return "it is not in USDC.e";
  const chainId = req.methodDetails?.chainId;
  if (chainId !== undefined && Number(chainId) !== TEMPO_CHAIN_ID) return "it is not on Tempo mainnet";
  if (typeof req.recipient !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(req.recipient)) return "it names no valid recipient";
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

/** A tempo charge priced: { challenge, usd, amount, payTo, caip } or null. */
export function tempoOption(c) {
  if (String(c?.method || "") !== "tempo" || String(c?.intent || "") !== "charge" || tempoChargeProblem(c)) return null;
  const amount = String(c.request.amount);
  return { kind: "tempo", challenge: c, amount, usd: Number(BigInt(amount)) / 10 ** TEMPO_DECIMALS, payTo: c.request.recipient, caip: TEMPO_CAIP2 };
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
 * or null when it does: on Tempo mainnet, one call, to USDC.e, a transfer or transferWithMemo
 * of exactly `amount` to `recipient`, with no native value (the server-side
 * buyer's rule, src/tempo-buyer.js credentialPaymentRefusal).
 */
export async function tempoCredentialProblem(credential, { amount, recipient }) {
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
  if (String(call?.to || "").toLowerCase() !== TEMPO_USDC_LC) return "the credential's transfer is not in USDC.e";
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
  return async (challenge, { recipient, amount }) => {
    const { Challenge } = await import("mppx");
    const client = Mppx.create({
      methods: [tempo.charge({ account, mode: "pull", allowedChainIds: [TEMPO_CHAIN_ID], expectedRecipients: [recipient], currencies: [TEMPO_USDC], maxAtomicAmount: String(amount) })],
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

/** The settlement an MPP answer carries: { success, reference } or null. */
export async function mppReceiptOf(res) {
  const raw = res?.headers?.get?.("payment-receipt");
  if (!raw) return null;
  try {
    const { Receipt } = await import("mppx");
    // The reader mppx keeps for received receipts: some sellers pad theirs.
    const r = Receipt.fromResponse(new Response(null, { headers: { "Payment-Receipt": String(raw).trim() } }));
    const reference = typeof r?.reference === "string" && /^[A-Za-z0-9_:.-]{1,200}$/.test(r.reference) ? r.reference : null;
    return { success: r?.status === "success", reference };
  } catch { return null; }
}
