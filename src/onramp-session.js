// POST /api/onramp-session: a free, one-time Coinbase Onramp link for a
// wallet that is short of USDC, issued ONLY to a request that proves it holds
// that wallet. OFF unless all three are set:
//
//   CDP_ONRAMP_PROJECT_ID       the CDP project the Onramp key belongs to (the switch)
//   CDP_ONRAMP_API_KEY_ID       an Onramp-only CDP secret API key (never the settlement key)
//   CDP_ONRAMP_API_KEY_SECRET   its secret (Ed25519 base64, or an EC P-256 PEM)
//
// Off, the route is not registered (a 404 like any unknown path) and no
// surface names it, so every surface reads as before.
//
// PROOF OF THE WALLET (the wallet sign-in scheme, src/wallet-sign-in.js). A
// request naming only {address, network} is answered 401 with a challenge: a
// sign-in message in the EIP-4361 layout for THIS origin, naming that address,
// a fixed statement, this route as its URI and resource, Base's chain id (or
// "mainnet" for Solana), a nonce, Issued At and an Expiration Time five
// minutes later. The caller signs it with the wallet (EIP-191 personal_sign
// on base, an Ed25519 signature of the message's UTF-8 bytes on solana) and
// POSTs {address, network, message, signature}. Only then is a link minted,
// and only for the address the signature proves.
//   - The challenge is stateless: its nonce is the expiry, 8 random bytes and
//     an HMAC (a key derived from the Onramp key secret, so every replica and
//     an overlapping deploy agree) over the network, the address, the expiry
//     and the random part. So issuing one keeps nothing, and a nonce made for
//     one address does not verify for another.
//   - Verify rebuilds the exact message from the nonce and the request's own
//     address and network and requires it byte for byte, then the signature
//     (an EOA signature on base; contract-wallet signatures are not read).
//   - Single use: a verified nonce is claimed by its SHA-256 digest in the
//     shared counter store (`onramp-nonce`) until it expires (at most five
//     minutes); a second claim is refused, and a store that does not answer
//     refuses the request (503) rather than risk a replay. The digest is all
//     that is kept: never the address, the message or the signature.
//   - A wallet sign-in nonce is not one of these (and the reverse): each is
//     refused by the other's check.
//
// On a proven request it mints a session token (POST api.developer.coinbase.com/onramp/v1/token,
// a fresh CDP JWT per call) for exactly that destination address on base or
// solana, asset USDC, and answers the hosted Onramp URL that token opens. The
// token works once and expires in minutes; Coinbase sells the USDC under its
// own terms and the money never passes through Agent402. The address is
// passed to Coinbase and never kept here: not logged, not counted, not stored.
// The caller's IP is not sent. Counted per client address on two limiters
// (challenges, and signed requests).
import { browserCrossSite } from "./own-origin-only.js";
import { mintCdpJwt } from "./tools/cdp-kit.js";
import { readTextCapped } from "./capped-body.js";
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import { getAddress, recoverMessageAddress } from "viem";
import { getBase58Encoder } from "@solana/kit";

export const ONRAMP_SESSION_PATH = "/api/onramp-session";
export const ONRAMP_ENV = Object.freeze({ project: "CDP_ONRAMP_PROJECT_ID", keyId: "CDP_ONRAMP_API_KEY_ID", keySecret: "CDP_ONRAMP_API_KEY_SECRET" });
const TOKEN_HOST = "api.developer.coinbase.com";
const TOKEN_PATH = "/onramp/v1/token";
export const TOKEN_ANSWER_MAX_BYTES = 16 * 1024;
export const ONRAMP_PAGE = "https://pay.coinbase.com/buy/select-asset";
const SHAPES = Object.freeze({
  base: /^0x[0-9a-fA-F]{40}$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
});

/** The Onramp key, or null when any of the three settings is missing. */
export function onrampConfig(env = process.env) {
  const project = String(env[ONRAMP_ENV.project] || "").trim();
  const keyId = String(env[ONRAMP_ENV.keyId] || "").trim();
  const keySecret = String(env[ONRAMP_ENV.keySecret] || "").trim();
  return project && keyId && keySecret ? { project, keyId, keySecret } : null;
}

/** The hosted Onramp page for one session token. */
export function onrampUrl(token, network) {
  const u = new URL(ONRAMP_PAGE);
  u.searchParams.set("sessionToken", token);
  u.searchParams.set("defaultNetwork", network);
  u.searchParams.set("defaultAsset", "USDC");
  return u.href;
}

// --- the wallet proof ---------------------------------------------------------------
/** How long a challenge may be signed and sent back: five minutes, never more. */
export const CHALLENGE_TTL_SECONDS = 300;
const SKEW_MS = 60_000;
const MAX_MESSAGE = 2048;
export const CHALLENGE_STATEMENT = "Sign to get a one-time link to buy USDC for this wallet on Coinbase. This only proves you hold this wallet: it moves no funds and grants nothing else.";
const NONCE_RE = /^[0-9a-f]{56}$/;
const CHAIN_LINE = Object.freeze({ base: { account: "Ethereum", chain: "8453" }, solana: { account: "Solana", chain: "mainnet" } });

/** The address as the message names it: EIP-55 on base, as sent on solana (base58 is never case-folded). */
export function proofAddress(network, address) {
  return network === "base" ? getAddress(String(address).toLowerCase()) : String(address);
}

/**
 * The exact message a wallet signs for one link (the EIP-4361 layout; the
 * Solana form differs only in its account word and chain). Pure: the server
 * builds it to issue a challenge and again to verify one, and the local
 * install (mcp/fund-link.js) builds the same text before it will sign.
 */
export function onrampChallengeMessage({ origin, network, address, nonce, expSeconds }) {
  const o = new URL(origin);
  const c = CHAIN_LINE[network];
  return [
    `${o.host} wants you to sign in with your ${c.account} account:`,
    address,
    "",
    CHALLENGE_STATEMENT,
    "",
    `URI: ${o.origin}${ONRAMP_SESSION_PATH}`,
    "Version: 1",
    `Chain ID: ${c.chain}`,
    `Nonce: ${nonce}`,
    `Issued At: ${new Date((expSeconds - CHALLENGE_TTL_SECONDS) * 1000).toISOString()}`,
    `Expiration Time: ${new Date(expSeconds * 1000).toISOString()}`,
    "Resources:",
    `- ${o.origin}${ONRAMP_SESSION_PATH}`,
  ].join("\n");
}

/** The challenge HMAC key, derived from the Onramp key secret (never sent anywhere). */
function challengeKeyOf(config) {
  return createHmac("sha256", String(config.keySecret)).update("agent402-onramp-challenge-v1").digest();
}
function nonceMac(key, network, address, expHex, rand) {
  return createHmac("sha256", key).update(`v1|${network}|${address}|${expHex}|${rand}`).digest("hex").slice(0, 32);
}

/** A fresh challenge for one address on one network; keeps nothing. */
export function issueOnrampChallenge({ config, origin, network, address, now = Date.now() }) {
  const addr = proofAddress(network, address);
  const expSeconds = Math.floor(now / 1000) + CHALLENGE_TTL_SECONDS;
  const expHex = expSeconds.toString(16).padStart(8, "0");
  const rand = randomBytes(8).toString("hex");
  const nonce = `${expHex}${rand}${nonceMac(challengeKeyOf(config), network, addr, expHex, rand)}`;
  return { message: onrampChallengeMessage({ origin, network, address: addr, nonce, expSeconds }), nonce, network, expiresAt: new Date(expSeconds * 1000).toISOString(), expiresInSeconds: CHALLENGE_TTL_SECONDS };
}

const refusal = (status, code, error) => ({ status, code, error });

function solanaSignatureBytes(signature) {
  try { const b = Buffer.from(getBase58Encoder().encode(signature)); if (b.length === 64) return b; } catch { /* not base58 */ }
  if (/^[A-Za-z0-9+/]{86}==$/.test(signature)) { const b = Buffer.from(signature, "base64"); if (b.length === 64) return b; }
  return null;
}

/**
 * Check one signed challenge for {network, address}. Resolves to
 * { nonceDigest, ttlMs } when the message is the one this server would issue
 * for that address, unexpired, and signed by that wallet; else { refused }.
 * Spends nothing: the caller claims the digest.
 */
export async function verifyOnrampProof({ config, origin, network, address, message, signature, now = Date.now() }) {
  if (typeof message !== "string" || !message || message.length > MAX_MESSAGE) return { refused: refusal(400, "bad_message", `"message" must be the challenge message, at most ${MAX_MESSAGE} characters`) };
  if (typeof signature !== "string" || !signature || signature.length > 200) return { refused: refusal(400, "bad_signature", network === "base" ? '"signature" must be a 65-byte hex signature (0x + 130 hex characters)' : '"signature" must be a 64-byte Ed25519 signature, base58 or base64') };
  const nonce = (/\nNonce: ([0-9a-f]{56})\n/.exec(message) || [])[1];
  if (!nonce || !NONCE_RE.test(nonce)) return { refused: refusal(401, "bad_message", "the message is not a challenge from this server; ask for a new one") };
  let addr;
  try { addr = proofAddress(network, address); } catch { return { refused: refusal(400, "bad_address", "the address is not a wallet address") }; }
  const expHex = nonce.slice(0, 8), rand = nonce.slice(8, 24), mac = nonce.slice(24);
  const want = Buffer.from(nonceMac(challengeKeyOf(config), network, addr, expHex, rand), "utf8");
  if (!timingSafeEqual(want, Buffer.from(mac, "utf8"))) return { refused: refusal(401, "wrong_challenge", "the challenge was not issued by this server for this address and network; ask for a new one") };
  const expSeconds = parseInt(expHex, 16);
  if (!(expSeconds * 1000 > now)) return { refused: refusal(401, "expired", "the challenge has expired; ask for a new one") };
  if (expSeconds * 1000 > now + CHALLENGE_TTL_SECONDS * 1000 + SKEW_MS) return { refused: refusal(401, "bad_time", "the challenge expires too far ahead; ask for a new one") };
  if (message !== onrampChallengeMessage({ origin, network, address: addr, nonce, expSeconds })) return { refused: refusal(401, "bad_message", "the message is not the challenge as issued; sign it unchanged") };
  let good = false;
  if (network === "base") {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return { refused: refusal(400, "bad_signature", '"signature" must be a 65-byte hex signature (0x + 130 hex characters)') };
    try { good = (await recoverMessageAddress({ message, signature })).toLowerCase() === addr.toLowerCase(); } catch { good = false; }
  } else {
    const sig = solanaSignatureBytes(signature);
    if (!sig) return { refused: refusal(400, "bad_signature", '"signature" must be a 64-byte Ed25519 signature, base58 or base64') };
    try {
      const pub = Buffer.from(getBase58Encoder().encode(addr));
      if (pub.length === 32) {
        const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub.toString("base64url") }, format: "jwk" });
        good = cryptoVerify(null, Buffer.from(message, "utf8"), key, sig);
      }
    } catch { good = false; }
  }
  if (!good) return { refused: refusal(401, "bad_signature", "the signature is not this wallet's signature of the challenge") };
  return { nonceDigest: createHash("sha256").update(`onramp-nonce|${nonce}`).digest("base64url"), ttlMs: Math.max(1_000, expSeconds * 1000 - now + SKEW_MS) };
}

/**
 * The single-use record when no shared store is handed in: this process's
 * map of used nonce digests, each until its challenge expires. Resolves to
 * true (first use), false (used) or null (full: refuse rather than forget).
 */
export function createNonceClaims({ max = 50_000, now = () => Date.now() } = {}) {
  const used = new Map(); // digest -> until ms
  return async (digest, ttlMs) => {
    const t = now();
    const prior = used.get(digest);
    if (prior !== undefined && prior > t) return false;
    if (used.size >= max) for (const [k, until] of used) if (until <= t) used.delete(k);
    if (used.size >= max) return null;
    used.set(digest, t + ttlMs);
    return true;
  };
}

/** Mint one session token; returns the token string or throws (message names no address). */
export async function mintOnrampToken({ address, network, config, fetchImpl = fetch, timeoutMs = 8000 }) {
  const jwt = await mintCdpJwt({ method: "POST", path: TOKEN_PATH, host: TOKEN_HOST, apiKeyId: config.keyId, apiKeySecret: config.keySecret });
  const r = await fetchImpl(`https://${TOKEN_HOST}${TOKEN_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ addresses: [{ address, blockchains: [network] }], assets: ["USDC"] }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (r.status !== 200) throw new Error(`the onramp token request answered ${r.status}`);
  // The answer is read up to TOKEN_ANSWER_MAX_BYTES; a longer one parses as nothing.
  const j = await readTextCapped(r, TOKEN_ANSWER_MAX_BYTES).then((t) => JSON.parse(t)).catch(() => null);
  const token = typeof j?.token === "string" && /^[A-Za-z0-9._~+/=-]{8,2048}$/.test(j.token) ? j.token : null;
  if (!token) throw new Error("the onramp token answer carried no token");
  return token;
}

/**
 * The route handler. `limit(req)` is the limiter's verdict; `mint` is
 * injectable for tests.
 */
// A browser on another site can send a CORS-simple POST (text/plain, no
// preflight) that it cannot read but that would still count against the
// visitor's own per-address limit. So a call is judged BEFORE the limiter:
// only a JSON body, and no browser request from another origin (an Origin
// other than this server's, or Sec-Fetch-Site naming another site). A server,
// an agent or the local MCP client sends neither header and is served as before.
export function crossSiteOrJsonRefusal(req, ownOrigin) {
  const type = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "send the request as JSON: Content-Type: application/json" };
  if (browserCrossSite(req, ownOrigin)) return { status: 403, error: "this route is not served to pages on other sites" };
  return null;
}

/**
 * The route handler. `limit(req)` is the signed-request limiter's verdict and
 * `challengeLimit(req)` the challenge limiter's; `claim(digest, ttlMs)` is the
 * single-use record (true, false, or null when it cannot answer); `mint` and
 * `now` are injectable for tests. `ownOrigin` is required: the message names it.
 */
export function createOnrampSessionRoute({ config, ownOrigin, limit = () => ({ limited: false }), challengeLimit = limit, claim = createNonceClaims(), mint = mintOnrampToken, log = () => {}, now = () => Date.now() }) {
  const origin = new URL(ownOrigin).origin;
  const tooMany = (res, rl) => {
    res.set("Retry-After", String(Math.max(1, Number(rl.retryAfterSeconds) || 60)));
    return res.status(429).json({ error: "too many onramp requests from this address; retry after the time in Retry-After" });
  };
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    const refused = crossSiteOrJsonRefusal(req, origin);
    if (refused) return res.status(refused.status).json({ error: refused.error });
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const signed = body.message !== undefined || body.signature !== undefined;
    const rl = (signed ? limit : challengeLimit)(req);
    if (rl?.limited) return tooMany(res, rl);
    const network = typeof body.network === "string" ? body.network.trim().toLowerCase() : "base";
    const shape = Object.prototype.hasOwnProperty.call(SHAPES, network) ? SHAPES[network] : null;
    if (!shape) return res.status(400).json({ error: `network must be one of: ${Object.keys(SHAPES).join(", ")}` });
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!shape.test(address)) return res.status(400).json({ error: `name one ${network} wallet address: {"address": "...", "network": "${network}"}` });
    if (!signed) {
      // No proof yet: the message to sign, for this address only. Nothing is kept.
      return res.status(401).json({
        error: "A link is made only for a wallet that signs for it. Sign challenge.message with this wallet and send it back.",
        code: "signature_required",
        challenge: issueOnrampChallenge({ config, origin, network, address, now: now() }),
        how: `${network === "base" ? "Sign the message with the wallet (EIP-191 personal_sign, as for a wallet sign-in)" : "Sign the message's UTF-8 bytes with the wallet (Ed25519; send the signature in base58)"}, then POST {"address", "network", "message", "signature"} to this route within ${CHALLENGE_TTL_SECONDS / 60} minutes. Each challenge works once.`,
      });
    }
    const proof = await verifyOnrampProof({ config, origin, network, address, message: body.message, signature: body.signature, now: now() });
    if (proof.refused) return res.status(proof.refused.status).json({ error: proof.refused.error, code: proof.refused.code });
    let first;
    try { first = await claim(proof.nonceDigest, proof.ttlMs); } catch { first = null; }
    if (first === null) {
      log("[onramp-session] the used-challenge record did not answer; the request was refused");
      res.set("Retry-After", "30");
      return res.status(503).json({ error: "the challenge could not be checked just now; ask for a new one and try again shortly", code: "challenge_store_unavailable" });
    }
    if (first !== true) return res.status(401).json({ error: "this challenge was already used; ask for a new one", code: "challenge_used" });
    let token;
    try { token = await mint({ address, network, config }); } catch (e) {
      // Fixed words and a status number only: no message that could carry the address.
      const status = (String(e?.message || "").match(/answered (\d{3})/) || [])[1];
      log(`[onramp-session] an onramp token could not be minted${status ? ` (HTTP ${status})` : ""}`);
      res.set("Retry-After", "60");
      return res.status(503).json({ error: "an onramp link could not be made just now; ask for a new challenge and try again shortly" });
    }
    return res.json({ onrampUrl: onrampUrl(token, network), network, asset: "USDC", singleUse: true, expiresInSeconds: 300, note: "Opens Coinbase's own page to buy USDC for this address; Coinbase sells it under its own terms. Agent402 never receives or holds the money and keeps no record of the address." });
  };
}
