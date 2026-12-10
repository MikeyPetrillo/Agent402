// The x402 payment schemes this package signs, and what to say when a 402
// offers none of them.
//
// Two schemes are signed:
//   exact  a fixed amount: EVM networks from AGENT_KEY (EIP-3009 or Permit2),
//          Solana from SOLANA_AGENT_KEY.
//   upto   a ceiling: EVM networks from AGENT_KEY. The buyer signs a Permit2
//          authorization for the accept's amount, the most the call may cost,
//          and the seller settles what the call used, never more than that.
//
// Every cap (per call, session budget, daily and monthly) is held against the
// amount signed, which for upto is the ceiling. What is booked as spent is the
// amount the settlement receipt says was settled, when it names one no larger
// than the ceiling, else the ceiling.
//
// When a 402 offers both, exact is taken: an upto payment moves the token
// through the Permit2 contract, which a wallet must approve once on chain, so
// a wallet that pays exact today keeps paying the same way. upto is signed
// only on a 402 that offers no exact accept this wallet can sign.

export const SIGNED_SCHEMES = Object.freeze({ exact: Object.freeze(["eip155", "solana"]), upto: Object.freeze(["eip155"]) });
/** The scheme names this package signs at all, whatever wallets are set. */
export const KNOWN_SCHEMES = Object.freeze(Object.keys(SIGNED_SCHEMES));

const familyOf = (network) => String(network || "").split(":")[0];

/** The schemes this package signs with the wallets set, by network family:
 *  { exact: ["eip155", "solana"], upto: ["eip155"] } with both keys. */
export function signedSchemes({ evm = false, solana = false } = {}) {
  const have = new Set([...(evm ? ["eip155"] : []), ...(solana ? ["solana"] : [])]);
  const out = {};
  for (const [scheme, families] of Object.entries(SIGNED_SCHEMES)) {
    const f = families.filter((x) => have.has(x));
    if (f.length) out[scheme] = f;
  }
  return out;
}

/** True when an accept's scheme and network can be signed with these wallets. */
export function acceptSignable(accept, wallets) {
  const s = signedSchemes(wallets);
  return Boolean(accept && typeof accept === "object" && Array.isArray(s[accept.scheme]) && s[accept.scheme].includes(familyOf(accept.network)));
}

/** A policy for an @x402/core x402Client: when the offer holds an exact
 *  accept, the upto accepts are dropped, so a wallet with no Permit2 approval
 *  keeps paying the way it always has; with no exact accept, the list stands. */
export function exactBeforeUpto(_version, accepts) {
  if (!Array.isArray(accepts)) return accepts;
  return accepts.some((a) => a?.scheme === "exact") ? accepts.filter((a) => a?.scheme !== "upto") : accepts;
}

const NETWORK_LABELS = Object.freeze({ eip155: "EVM", solana: "Solana" });
const familyLabel = (f) => NETWORK_LABELS[f] || f;
const KEY_FOR = Object.freeze({ eip155: "AGENT_KEY", solana: "SOLANA_AGENT_KEY" });

/** Why a 402's accepts hold nothing this package can sign with these
 *  wallets, or null when one can be signed. The answer names the schemes
 *  offered, the ones this package signs, whether a newer agent402-mcp may
 *  sign an offered scheme, and the key that would sign one it knows. */
export function unpayableSchemes(accepts, wallets, { version = "" } = {}) {
  const list = Array.isArray(accepts) ? accepts.filter((a) => a && typeof a === "object") : [];
  if (list.some((a) => acceptSignable(a, wallets))) return null;
  const offered = [...new Set(list.map((a) => `${String(a.scheme || "unnamed").slice(0, 40)} on ${String(a.network || "an unnamed network").slice(0, 60)}`))].slice(0, 12);
  const offeredSchemes = [...new Set(list.map((a) => String(a.scheme || "").slice(0, 40)).filter(Boolean))];
  const unknown = offeredSchemes.filter((s) => !KNOWN_SCHEMES.includes(s));
  const signs = signedSchemes(wallets);
  const signsText = Object.entries(signs).map(([s, f]) => `${s} (${f.map(familyLabel).join(", ")})`).join(" and ") || "nothing yet (no wallet key is set)";
  // A scheme this package knows, offered on a network family whose key is not set.
  const keys = [...new Set(list.filter((a) => KNOWN_SCHEMES.includes(a.scheme) && SIGNED_SCHEMES[a.scheme].includes(familyOf(a.network))).map((a) => KEY_FOR[familyOf(a.network)]).filter(Boolean))];
  const v = version ? ` ${version}` : "";
  const parts = [
    `This route's 402 offers ${offered.join(", ") || "no payment option"}; this agent402-mcp${v} signs ${signsText}, so none of its options can be signed here and nothing was signed.`,
  ];
  if (unknown.length) parts.push(`agent402-mcp${v} does not sign the ${unknown.join(", ")} scheme${unknown.length > 1 ? "s" : ""}: update agent402-mcp (npx -y agent402-mcp@latest) in case a newer release signs ${unknown.length > 1 ? "them" : "it"}.`);
  if (keys.length) parts.push(`Setting ${keys.join(" or ")} on this MCP server would let it sign an option this 402 offers.`);
  parts.push("This is not about the wallet's balance.");
  return { offered, offeredSchemes, signs, unknownSchemes: unknown, keys, text: parts.join(" ") };
}

/** The USD amount a settlement receipt says was settled for an upto
 *  payment, read from the PAYMENT-RESPONSE header: its `amount` in base units
 *  over `decimals`, when the receipt says success, names a whole amount no
 *  larger than the signed ceiling and, when it names a network, names the
 *  payment's. null for any other payment or receipt (the caller books the
 *  amount signed). */
export function uptoSettledUsd(headerValue, accepted, decimals) {
  if (!accepted || accepted.scheme !== "upto" || !Number.isInteger(decimals)) return null;
  if (typeof headerValue !== "string" || !headerValue.trim()) return null;
  let doc;
  try { doc = JSON.parse(Buffer.from(headerValue.trim(), "base64").toString("utf8")); } catch { return null; }
  if (!doc || typeof doc !== "object" || doc.success !== true) return null;
  if (doc.network != null && String(doc.network) !== String(accepted.network)) return null;
  const amount = doc.amount, max = accepted.amount;
  if (!/^\d{1,30}$/.test(String(amount ?? "")) || !/^\d{1,30}$/.test(String(max ?? ""))) return null;
  if (BigInt(amount) > BigInt(max)) return null;
  return Number(amount) / 10 ** decimals;
}

/** An upto scheme client that never signs the raw approve() transaction a
 *  402 may ask for (erc20ApprovalGasSponsoring signs an unlimited approval
 *  of Permit2 as a whole transaction) and never reads the chain: the gas
 *  sponsoring extensions are not passed to it, so it signs the Permit2
 *  authorization for the accept's amount and nothing else. */
export function uptoClientOf(UptoEvmScheme, signer) {
  const inner = new UptoEvmScheme(signer);
  return {
    scheme: "upto",
    findDefaultAsset: typeof inner.findDefaultAsset === "function" ? inner.findDefaultAsset.bind(inner) : undefined,
    createPaymentPayload: (x402Version, requirements, context) => inner.createPaymentPayload(x402Version, requirements, context ? { ...context, extensions: undefined } : context),
  };
}

/** True when a refused upto payment's answer says the wallet has not
 *  approved the Permit2 contract for the token (the reason a facilitator
 *  names; read from a 402 body or its error field). */
export function permit2ApprovalMissing(text) {
  return /permit2_allowance_required|permit2[_ ]?(allowance|approval)/i.test(String(text || "").slice(0, 8192));
}
