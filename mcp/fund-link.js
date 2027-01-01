// A one-time link to buy USDC for this computer's wallet, asked of the
// Agent402 service's POST /api/onramp-session when a payment from that
// wallet is refused because it holds too little. The service offers the
// route only while it holds an Onramp key; off, it answers 404 and nothing
// is shown. A link is asked for only at that moment, never ahead of time: it
// works once and expires within minutes.
//
// The service makes a link only for a wallet that proves it holds the
// address: the first POST names the wallet and is answered 401 with a
// one-time sign-in message; this computer's wallet signs it and the second
// POST sends it back with the signature. Before signing, the message is
// rebuilt here from its nonce and expiry and must equal, byte for byte, the
// message for THIS service's origin, this route, this wallet's address and
// network, with the fixed statement, expiring within five minutes. Anything
// else is not signed, so a service cannot have the wallet sign text of its
// choosing (another site's sign-in, a transaction).
//
// Sent: the wallet's public address, its network, the message and its
// signature, nothing else. Kept: nothing (the link is returned to the
// caller and not written anywhere).

import { jsonOf } from "./discovery.js";

/** The networks the service makes a link for, by CAIP-2 id. */
export const FUND_NETWORKS = Object.freeze({ "eip155:8453": "base", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana" });
export const FUND_CAIP_BY_NETWORK = Object.freeze(Object.fromEntries(Object.entries(FUND_NETWORKS).map(([caip, n]) => [n, caip])));

/** The note every link carries (no "card", "instant" or "free" about the buy). */
export const FUND_NOTE = "Opens Coinbase's own page to buy USDC for this wallet's address, to fund it for the payments it already makes; Coinbase asks you to sign in to a Coinbase account, or to create one, and sells the USDC under its own terms and fees; whether you can buy, and how you pay, depend on where you live, and Coinbase's page decides that and any identity check it asks for. The link works once and expires within minutes, so open it in a browser now.";

const ROUTE = "/api/onramp-session";
/** The challenge's life on the service; a message expiring later is not signed. */
export const FUND_CHALLENGE_TTL_SECONDS = 300;
const SKEW_MS = 60_000;
/** The service's fixed statement (src/onramp-session.js CHALLENGE_STATEMENT). */
export const FUND_CHALLENGE_STATEMENT = "Sign to get a one-time link to buy USDC for this wallet on Coinbase. This only proves you hold this wallet: it moves no funds and grants nothing else.";
const CHAIN_LINE = Object.freeze({ base: { account: "Ethereum", chain: "8453" }, solana: { account: "Solana", chain: "mainnet" } });

/** The message the service issues for one wallet (the same builder as the service's). Pure. */
export function fundChallengeMessage({ origin, network, address, nonce, expSeconds }) {
  const o = new URL(origin);
  const c = CHAIN_LINE[network];
  return [
    `${o.host} wants you to sign in with your ${c.account} account:`,
    address,
    "",
    FUND_CHALLENGE_STATEMENT,
    "",
    `URI: ${o.origin}${ROUTE}`,
    "Version: 1",
    `Chain ID: ${c.chain}`,
    `Nonce: ${nonce}`,
    `Issued At: ${new Date((expSeconds - FUND_CHALLENGE_TTL_SECONDS) * 1000).toISOString()}`,
    `Expiration Time: ${new Date(expSeconds * 1000).toISOString()}`,
    "Resources:",
    `- ${o.origin}${ROUTE}`,
  ].join("\n");
}

/**
 * True when `message` is exactly the challenge the service at `origin` would
 * issue for `address` on `network`, unexpired and expiring within the
 * challenge's life. `address` is as the message names it (EIP-55 on base).
 */
export function isFundChallengeFor({ message, origin, network, address, now = Date.now() }) {
  if (typeof message !== "string" || message.length > 2048 || !CHAIN_LINE[network]) return false;
  const nonce = (/\nNonce: ([0-9a-f]{56})\n/.exec(message) || [])[1];
  if (!nonce) return false;
  const expSeconds = parseInt(nonce.slice(0, 8), 16);
  if (!(expSeconds * 1000 > now) || expSeconds * 1000 > now + FUND_CHALLENGE_TTL_SECONDS * 1000 + SKEW_MS) return false;
  try { return message === fundChallengeMessage({ origin, network, address, nonce, expSeconds }); } catch { return false; }
}

async function postJson(url, body, fetchImpl, signal) {
  const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), signal, redirect: "error" });
  const j = await jsonOf(r).catch(() => null);
  return { status: r.status, body: j };
}

/**
 * Ask `base` for a link for the wallet `signer` holds on the network `caip` names.
 * `signer` is { address, signMessage(text) => Promise<string> } (EIP-191 hex
 * on base; a base58 Ed25519 signature on solana).
 * @returns {Promise<{onrampUrl:string, network:string, address:string, singleUse:true, note:string}|null>}
 *   null when the network has none, there is no signer, the service does not
 *   offer one, its challenge is not the one for this wallet and service, or
 *   the answer is not a link to Coinbase's own page.
 */
export async function mintFundLink({ base, caip, signer, fetchImpl = fetch, timeoutMs = 6000, now = () => Date.now() }) {
  const network = FUND_NETWORKS[caip];
  const address = signer?.address;
  if (!network || typeof address !== "string" || !address || typeof signer.signMessage !== "function" || typeof base !== "string" || !base) return null;
  let origin;
  try { origin = new URL(base).origin; } catch { return null; }
  // Closing slashes are counted off the end, not matched: one pass whatever the text.
  let end = base.length;
  while (end > 0 && base.charCodeAt(end - 1) === 47) end--;
  const url = `${base.slice(0, end)}${ROUTE}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const first = await postJson(url, { address, network }, fetchImpl, ctl.signal);
    const message = first.status === 401 && first.body?.code === "signature_required" ? first.body?.challenge?.message : null;
    if (!isFundChallengeFor({ message, origin, network, address, now: now() })) return null;
    const signature = await signer.signMessage(message);
    if (typeof signature !== "string" || !signature) return null;
    const second = await postJson(url, { address, network, message, signature }, fetchImpl, ctl.signal);
    if (second.status !== 200) return null;
    const link = typeof second.body?.onrampUrl === "string" ? second.body.onrampUrl : "";
    let u;
    try { u = new URL(link); } catch { return null; }
    if (u.protocol !== "https:" || u.hostname !== "pay.coinbase.com") return null;
    return { onrampUrl: u.href, network, address, singleUse: true, note: FUND_NOTE };
  } catch { return null; } finally { clearTimeout(t); }
}
