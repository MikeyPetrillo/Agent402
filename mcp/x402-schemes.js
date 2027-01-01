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
// ceiling signed: a seller's own PAYMENT-RESPONSE is its word, never proof of
// what it took. Only Agent402's own host books less, and only from the price
// on its signed receipt (the Agent402-Receipt header, checked here against the
// host's published receipt key; ownUptoUsd), when that host is the default
// https://agent402.tools or a deployment on this computer (receiptKeysLoader).
//
// When a 402 offers both, exact is taken: an upto payment moves the token
// through the Permit2 contract, which a wallet must approve once on chain, so
// a wallet that pays exact today keeps paying the same way. upto is signed
// only on a 402 that offers no exact accept this wallet can sign.

import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { jsonOf } from "./discovery.js";
import { shownNetwork, shownScheme, UNRECOGNIZED_NETWORK, UNRECOGNIZED_SCHEME, MAX_NETWORKS_LISTED, MAX_SCHEMES_LISTED } from "./seller-words.js";

export const SIGNED_SCHEMES = Object.freeze({ exact: Object.freeze(["eip155", "solana"]), upto: Object.freeze(["eip155"]) });
/** The scheme names this package signs at all, whatever wallets are set. */
export const KNOWN_SCHEMES = Object.freeze(Object.keys(SIGNED_SCHEMES));

const familyOf = (network) => (typeof network === "string" ? network.split(":")[0] : "");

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
  return Boolean(accept && typeof accept === "object" && typeof accept.scheme === "string" && Array.isArray(s[accept.scheme]) && s[accept.scheme].includes(familyOf(accept.network)));
}

/** A policy for an @x402/core x402Client: when the offer holds an exact
 *  accept, the upto accepts are dropped, so a wallet with no Permit2 approval
 *  keeps paying the way it always has; with no exact accept, the list stands. */
export function exactBeforeUpto(_version, accepts) {
  if (!Array.isArray(accepts)) return accepts;
  return accepts.some((a) => a?.scheme === "exact") ? accepts.filter((a) => a?.scheme !== "upto") : accepts;
}

const NETWORK_LABELS = Object.freeze({ eip155: "EVM", solana: "Solana", stellar: "Stellar", algorand: "Algorand", lnbtc: "Lightning (lnbtc)" });
/** Everything this package signs over x402, said once: the tail of a refusal
 *  for a 402 it cannot sign, so the reader knows what to ask the seller for. */
export const CAN_PAY_X402 = "What this package can pay over x402: exact on an EVM chain (AGENT_KEY) or on Solana (SOLANA_AGENT_KEY), and upto on an EVM chain (AGENT_KEY).";
const familyLabel = (f) => NETWORK_LABELS[f] || f;
const KEY_FOR = Object.freeze({ eip155: "AGENT_KEY", solana: "SOLANA_AGENT_KEY" });

/** Why a 402's accepts hold nothing this package can sign with these
 *  wallets, or null when one can be signed. The answer names the schemes
 *  offered, the ones this package signs, whether a newer agent402-mcp may
 *  sign an offered scheme, and the key that would sign one it knows. A
 *  seller's own network and scheme names are printed only when they are known
 *  (./seller-words.js), in the text and in the fields. */
export function unpayableSchemes(accepts, wallets, { version = "" } = {}) {
  const list = Array.isArray(accepts) ? accepts.filter((a) => a && typeof a === "object") : [];
  if (list.some((a) => acceptSignable(a, wallets))) return null;
  const offered = [...new Set(list.map((a) => `${a.scheme ? shownScheme(a.scheme) : "unnamed"} on ${a.network ? shownNetwork(a.network) : "an unnamed network"}`))].slice(0, MAX_NETWORKS_LISTED);
  const offeredSchemes = [...new Set(list.filter((a) => a.scheme).map((a) => shownScheme(a.scheme)))].slice(0, MAX_SCHEMES_LISTED);
  const unknown = offeredSchemes.filter((s) => !KNOWN_SCHEMES.includes(s));
  const signs = signedSchemes(wallets);
  const signsText = Object.entries(signs).map(([s, f]) => `${s} (${f.map(familyLabel).join(", ")})`).join(" and ") || "nothing yet (no wallet key is set)";
  // A scheme this package knows, offered on a network family whose key is not set.
  const keys = [...new Set(list.filter((a) => KNOWN_SCHEMES.includes(a.scheme) && SIGNED_SCHEMES[a.scheme].includes(familyOf(a.network))).map((a) => KEY_FOR[familyOf(a.network)]).filter(Boolean))];
  const v = version ? ` ${version}` : "";
  const parts = [
    `This route's 402 offers ${offered.join(", ") || "no payment option"}; this agent402-mcp${v} signs ${signsText}, so none of its options can be signed here and nothing was signed.`,
  ];
  // A network family no key of this package signs (Stellar, Algorand, any other), whatever the scheme.
  const unsignedFamilies = [...new Set(list.filter((a) => a.network).map((a) => { const f = familyOf(a.network); return Object.hasOwn(NETWORK_LABELS, f) || shownNetwork(a.network) !== UNRECOGNIZED_NETWORK ? f : UNRECOGNIZED_NETWORK; }).filter((f) => !Object.keys(KEY_FOR).includes(f)))].slice(0, 6);
  if (unsignedFamilies.length) parts.push(`agent402-mcp${v} does not sign payments on ${unsignedFamilies.map(familyLabel).join(" or ")}.`);
  const named = unknown.filter((s) => s !== UNRECOGNIZED_SCHEME);
  const unsigned = [named.length ? `the ${named.join(", ")} scheme${named.length > 1 ? "s" : ""}` : "", named.length < unknown.length ? UNRECOGNIZED_SCHEME : ""].filter(Boolean).join(" or ");
  if (unknown.length) parts.push(`agent402-mcp${v} does not sign ${unsigned}: update agent402-mcp (npx -y agent402-mcp@latest) in case a newer release signs ${unknown.length > 1 ? "them" : "it"}.`);
  if (keys.length) parts.push(`Setting ${keys.join(" or ")} on this MCP server would let it sign an option this 402 offers.`);
  parts.push(CAN_PAY_X402);
  parts.push("This is not about the wallet's balance.");
  return { offered, offeredSchemes, signs, unknownSchemes: unknown, unsignedFamilies, keys, text: parts.join(" ") };
}

/** The one gas sponsoring key this package answers: an EIP-2612 permit that
 *  approves Permit2 for exactly the accept's amount (the payment contract
 *  accepts a permit only for the amount the payment moves), signed only when
 *  the wallet's allowance was read on chain and is short of that amount, so a
 *  wallet that never approved Permit2 can pay an upto-only route without an
 *  approval transaction of its own. Each such payment carries its own permit;
 *  a wallet that approves Permit2 from its own wallet signs none. */
export const EIP2612_GAS_SPONSORING_KEY = "eip2612GasSponsoring";
/** Base mainnet's public RPC, read only for the token allowance and the permit
 *  nonce; AGENT402_BASE_RPC_URL replaces it. */
export const DEFAULT_BASE_RPC_URL = "https://mainnet.base.org";
export const BASE_RPC_VAR = "AGENT402_BASE_RPC_URL";
const BASE_CHAIN_ID = 8453;
const BASE_NETWORK = `eip155:${BASE_CHAIN_ID}`;
const ALLOWANCE_ABI = [{ type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] }];
const NONCES_ABI = [{ type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] }];
// Permit2's canonical address, the same on every EVM chain.
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };

/** The error a permit nonce that could not be read throws: it names the
 *  variable and never the address (an RPC library's own error quotes the URL,
 *  which may hold a key), and says nothing was signed or sent. */
export function baseRpcReadMessage(customRpc) {
  return customRpc
    ? `the Base RPC set in ${BASE_RPC_VAR} could not be read for the permit nonce, so nothing was signed or sent; try again or use another RPC`
    : `Base's public RPC could not be read for the permit nonce, so nothing was signed or sent; try again, or set ${BASE_RPC_VAR} to your own Base RPC`;
}

// One sponsored payment per wallet at a time, in this process: a permit's
// nonce is the token's, so a second permit signed while the first's payment is
// still in flight carries a stale nonce, and the server sponsors one payment
// per payer at a time. A payment that needs a permit takes the wallet's turn
// and keeps it until its paid call ends (the `hold` option hands the release to
// the caller, which calls it then); the next one starts after it. A payment
// that needs no permit takes no turn.
const SPONSORED_TURNS = new Map(); // lower-cased owner -> the tail of its queue
// The most a turn is kept with no release: the authorization's own validity, capped.
const TURN_BACKSTOP_MAX_MS = 600_000;
function takeSponsoredTurn(owner, backstopMs) {
  const k = String(owner).toLowerCase();
  const prev = SPONSORED_TURNS.get(k);
  let free;
  const done = new Promise((r) => { free = r; });
  const tail = (prev || Promise.resolve()).then(() => done);
  SPONSORED_TURNS.set(k, tail);
  tail.then(() => { if (SPONSORED_TURNS.get(k) === tail) SPONSORED_TURNS.delete(k); });
  let released = false;
  let timer = null;
  const release = () => { if (released) return; released = true; clearTimeout(timer); free(); };
  return (prev || Promise.resolve()).then(() => {
    timer = setTimeout(release, Math.min(Math.max(1000, backstopMs), TURN_BACKSTOP_MAX_MS));
    if (typeof timer?.unref === "function") timer.unref();
    return { release, waited: Boolean(prev) };
  });
}

/** An upto scheme client that never signs the raw approve() transaction a
 *  402 may ask for (erc20ApprovalGasSponsoring signs an unlimited approval
 *  of Permit2 as a whole transaction): of the sponsoring extensions a 402
 *  declares, only eip2612GasSponsoring is answered. That one is a typed-data
 *  permit approving Permit2 (the only spender) for the accept's amount, signed
 *  only when the wallet's Permit2 allowance on that token was READ and is
 *  below the accept's amount; the Permit2 authorization beside it is for the
 *  accept's amount, the ceiling every cap is held against, as always. The allowance and the permit nonce are read here,
 *  before anything is signed, from the signer's own readContract or else from
 *  Base's RPC (`rpcUrl`, Base only):
 *    - allowance unread (the RPC failed): the permit key is dropped and the
 *      Permit2 authorization is signed alone, as a call that declared no
 *      sponsoring is, so an approved wallet still pays and an unapproved one
 *      is answered by the seller as before;
 *    - allowance covers the amount: no permit;
 *    - allowance short, nonce unread: a fixed sentence naming the variable
 *      (baseRpcReadMessage), nothing signed or sent.
 *  No RPC error's own text (which quotes the URL) ever leaves this client. On
 *  any other network, with no reader, no chain is read and no permit is
 *  signed. `customRpc` says the URL came from AGENT402_BASE_RPC_URL.
 *  A payment that signs a permit takes the wallet's sponsored turn
 *  (takeSponsoredTurn) and hands its release to `hold(release)`, which
 *  returns true when it will call it once the paid call ends; with no `hold`,
 *  or one that returns false, the turn is released at once. A payment that
 *  waited for a turn reads the allowance again, since the call before it may
 *  have left enough; when that read fails, it throws the unread-nonce
 *  sentence and nothing is signed or sent. */
/** The error an unread Base RPC answer throws: the fixed sentence, never the RPC's own text. */
function baseRpcReadError(customRpc) {
  const e = new Error(baseRpcReadMessage(customRpc));
  e.code = "BASE_RPC_READ_FAILED";
  return e;
}
export function uptoClientOf(UptoEvmScheme, signer, { rpcUrl = DEFAULT_BASE_RPC_URL, customRpc = false, hold = null } = {}) {
  const plain = new UptoEvmScheme(signer);
  let rpcRead = null;
  const readerFor = (network) => {
    if (typeof signer?.readContract === "function") return (args) => signer.readContract(args);
    if (network !== BASE_NETWORK || !rpcUrl) return null;
    return async (args) => {
      rpcRead ??= (async () => {
        const { createPublicClient, http } = await import("viem");
        const c = createPublicClient({ transport: http(rpcUrl, { timeout: 10_000, retryCount: 1 }) });
        return (a) => c.readContract(a);
      })();
      return (await rpcRead)(args);
    };
  };
  const createPaymentPayload = async (x402Version, requirements, context) => {
    const sponsoring = context ? onlyPermitSponsoring(context.extensions) : undefined;
    const bare = context ? { ...context, extensions: undefined } : context;
    const read = sponsoring ? readerFor(requirements?.network) : null;
    if (!sponsoring || !read || !requirements?.extra?.name || !requirements?.extra?.version) return plain.createPaymentPayload(x402Version, requirements, bare);
    const owner = signer.address;
    let allowance;
    try {
      allowance = BigInt(await read({ address: requirements.asset, abi: ALLOWANCE_ABI, functionName: "allowance", args: [owner, PERMIT2] }));
    } catch {
      return plain.createPaymentPayload(x402Version, requirements, bare);
    }
    if (allowance >= BigInt(requirements.amount)) return plain.createPaymentPayload(x402Version, requirements, bare);
    const turn = await takeSponsoredTurn(owner, Number(requirements.maxTimeoutSeconds || 300) * 1000);
    let handed = false;
    try {
      if (turn.waited) {
        // The allowance read short before the wait: one that cannot be read
        // again is answered like an unread nonce (nothing signed or sent),
        // never with a payment that carries no permit.
        try {
          allowance = BigInt(await read({ address: requirements.asset, abi: ALLOWANCE_ABI, functionName: "allowance", args: [owner, PERMIT2] }));
        } catch {
          throw baseRpcReadError(customRpc);
        }
        if (allowance >= BigInt(requirements.amount)) return plain.createPaymentPayload(x402Version, requirements, bare);
      }
      let nonce;
      try {
        nonce = BigInt(await read({ address: requirements.asset, abi: NONCES_ABI, functionName: "nonces", args: [owner] }));
      } catch {
        throw baseRpcReadError(customRpc);
      }
      // The Permit2 authorization for the accept's amount, then the permit,
      // signed here from what was read: Permit2 as its spender, the accept's
      // amount as its value (the value the payment contract requires), expiring
      // with the authorization it rides with.
      const result = await plain.createPaymentPayload(x402Version, requirements, bare);
      const deadline = String(result?.payload?.permit2Authorization?.deadline ?? Math.floor(Date.now() / 1000 + Number(requirements.maxTimeoutSeconds || 300)));
      const value = BigInt(requirements.amount);
      const chainId = Number(String(requirements.network).split(":")[1]);
      const signature = await signer.signTypedData({
        domain: { name: requirements.extra.name, version: requirements.extra.version, chainId, verifyingContract: requirements.asset },
        types: PERMIT_TYPES,
        primaryType: "Permit",
        message: { owner, spender: PERMIT2, value, nonce, deadline: BigInt(deadline) },
      });
      const info = { from: owner, asset: requirements.asset, spender: PERMIT2, amount: value.toString(), nonce: nonce.toString(), deadline, signature, version: "1" };
      try { handed = typeof hold === "function" && hold(turn.release) === true; } catch { handed = false; }
      return { ...result, extensions: { [EIP2612_GAS_SPONSORING_KEY]: { info } } };
    } finally {
      if (!handed) turn.release();
    }
  };
  /** After a payment whose sponsored permit was refused for the allowance
   *  (permit2_allowance_required): a load-balanced RPC node behind the latest
   *  block can answer a stale nonce or allowance. Waits, at most `boundMs`,
   *  until the token's nonce for the owner reads other than the nonce the
   *  refused permit was signed with (read every `stepMs`), then returns; a
   *  read that fails counts as no change. Signs and sends nothing. */
  const awaitFreshPermitRead = async (paymentPayload, { boundMs = SPONSORED_RETRY_BOUND_MS, stepMs = 250 } = {}) => {
    const info = paymentPayload?.extensions?.[EIP2612_GAS_SPONSORING_KEY]?.info;
    const read = info ? readerFor(paymentPayload?.accepted?.network) : null;
    if (!read || typeof info.asset !== "string") return false;
    const until = Date.now() + Math.max(0, boundMs);
    for (;;) {
      try {
        const n = BigInt(await read({ address: info.asset, abi: NONCES_ABI, functionName: "nonces", args: [signer.address] }));
        if (n.toString() !== String(info.nonce)) return true;
      } catch { /* no change read */ }
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise((r) => { const t = setTimeout(r, Math.min(stepMs, left)); t.unref?.(); });
    }
  };
  return {
    scheme: "upto",
    findDefaultAsset: typeof plain.findDefaultAsset === "function" ? plain.findDefaultAsset.bind(plain) : undefined,
    createPaymentPayload,
    awaitFreshPermitRead,
  };
}
/** A 402's extensions narrowed to the EIP-2612 sponsoring key, or undefined. */
export function onlyPermitSponsoring(extensions) {
  const e = extensions && typeof extensions === "object" ? extensions[EIP2612_GAS_SPONSORING_KEY] : undefined;
  return e && typeof e === "object" ? { [EIP2612_GAS_SPONSORING_KEY]: e } : undefined;
}

/** The payment's sponsored permit (its EIP-2612 sponsoring info), or null. */
export function sponsoredPermitOf(paymentPayload) {
  const info = paymentPayload?.extensions?.[EIP2612_GAS_SPONSORING_KEY]?.info;
  return info && typeof info === "object" && typeof info.signature === "string" ? info : null;
}
/** The longest a refused sponsored payment waits for a fresh nonce read before its one retry. */
export const SPONSORED_RETRY_BOUND_MS = 2_000;

/** True when a refused upto payment's answer says the wallet has not
 *  approved the Permit2 contract for the token (the reason a facilitator
 *  names; read from a 402 body or its error field). */
export function permit2ApprovalMissing(text) {
  return /permit2_allowance_required|permit2[_ ]?(allowance|approval)/i.test(String(text || "").slice(0, 8192));
}

// ---- Agent402's signed receipts (src/receipt-signing.js) --------------------
export const OWN_RECEIPT_HEADER = "agent402-receipt";
export const OWN_RECEIPT_KEYS_PATH = "/.well-known/agent402-receipt-key.json";
const OWN_DEFAULT_ORIGIN = "https://agent402.tools";
const RECEIPT_TYP = "agent402-receipt+jws";
const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_RETRY_MS = 60 * 1000;

/** True when `base` is a host whose own receipt key this package trusts: the
 *  default https://agent402.tools, or a deployment on this computer (a
 *  loopback address). Any other host's key is its own word about itself. */
export function receiptKeysTrusted(base) {
  let u;
  try { u = new URL(String(base)); } catch { return false; }
  if (u.origin === OWN_DEFAULT_ORIGIN) return true;
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (u.protocol === "http:" || u.protocol === "https:") && (h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h));
}

/** A reader of the published receipt keys of `base` (the package's own host),
 *  kept an hour; null for a host receiptKeysTrusted refuses, or while the
 *  document cannot be read (tried again after a minute). */
export function receiptKeysLoader({ base, fetchImpl, now = () => Date.now() }) {
  if (!receiptKeysTrusted(base)) return async () => null;
  const url = `${String(base).replace(/\/$/, "")}${OWN_RECEIPT_KEYS_PATH}`;
  let cached = null, at = 0, failedAt = -Infinity, inflight = null;
  return async () => {
    const t = now();
    if (cached && t - at < KEYS_TTL_MS) return cached;
    if (t - failedAt < KEYS_RETRY_MS) return cached;
    if (!inflight) inflight = (async () => {
      try {
        const r = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error("unread");
        const doc = await jsonOf(r);
        const keys = (Array.isArray(doc?.keys) ? doc.keys : []).filter((k) => k && typeof k.kid === "string" && typeof k.x === "string" && /^[A-Za-z0-9_-]{43}$/.test(k.x) && (k.crv == null || k.crv === "Ed25519")).slice(0, 16);
        cached = keys.length ? keys : null; at = now();
        if (!cached) failedAt = now();
      } catch { failedAt = now(); }
      finally { inflight = null; }
      return cached;
    })();
    return inflight;
  };
}

const sha256hex = (b) => createHash("sha256").update(b).digest("hex");
const transactionOf = (headerValue) => {
  if (typeof headerValue !== "string" || !headerValue.trim() || headerValue.length > 16384) return null;
  try { const d = JSON.parse(Buffer.from(headerValue.trim(), "base64").toString("utf8")); return d && d.success === true && typeof d.transaction === "string" && d.transaction ? d.transaction : null; } catch { return null; }
};

/** The USD an upto payment to Agent402's own host is booked at: the price
 *  on its signed receipt, when the receipt verifies against `keys` (EdDSA
 *  over Ed25519, issued inside the key's validity), covers exactly `body`,
 *  names the payment's network, the settlement transaction PAYMENT-RESPONSE
 *  names and, when it names one, the payment's payTo, and its price is no
 *  larger than `ceilingUsd`. null for anything else: the caller books the
 *  ceiling signed. */
export function ownUptoUsd({ receipt, paymentResponse, keys, body, accepted, ceilingUsd }) {
  if (!Array.isArray(keys) || !keys.length || typeof receipt !== "string" || receipt.length > 8192) return null;
  if (!accepted || accepted.scheme !== "upto" || body == null) return null;
  const parts = receipt.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  let head, record;
  try { head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); record = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return null; }
  if (!head || head.alg !== "EdDSA" || head.typ !== RECEIPT_TYP || typeof head.kid !== "string") return null;
  if (!record || typeof record !== "object" || record.v !== 1) return null;
  const key = keys.find((k) => k.kid === head.kid);
  if (!key) return null;
  let sigOk = false;
  try { sigOk = edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" }), Buffer.from(parts[2], "base64url")); } catch { sigOk = false; }
  if (!sigOk) return null;
  const iat = Date.parse(record.iat);
  if (!Number.isFinite(iat) || (key.validFrom && iat < Date.parse(key.validFrom)) || (key.validUntil && iat >= Date.parse(key.validUntil))) return null;
  if (record.responseSha256 !== sha256hex(Buffer.isBuffer(body) ? body : Buffer.from(body))) return null;
  if (String(record.network ?? "") !== String(accepted.network ?? "")) return null;
  const tx = transactionOf(paymentResponse);
  if (!tx || record.settlement !== tx) return null;
  if (record.payTo != null && String(record.payTo).toLowerCase() !== String(accepted.payTo ?? "").toLowerCase()) return null;
  if (typeof record.priceUsd !== "string" || !/^\d{1,12}(\.\d{1,12})?$/.test(record.priceUsd)) return null;
  const usd = Number(record.priceUsd);
  if (!Number.isFinite(usd) || usd < 0 || !(usd <= Number(ceilingUsd) + 1e-9)) return null;
  return usd;
}
