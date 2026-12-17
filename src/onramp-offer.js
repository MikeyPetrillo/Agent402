// Where the one-time "Buy USDC" link (POST /api/onramp-session,
// src/onramp-session.js) is offered: a refused payment's 402 when the paying
// wallet is short (src/verify-hint.js), payment.info on the hosted connector
// (src/next-step.js emptyWalletGuide), /api/pricing, /openapi.json, /llms.txt,
// /start, /how-to-pay, the "get a wallet" step on the setup pages
// (src/get-a-wallet.js) and its guide (/guides/buy-usdc). Every one of them
// reads onrampOffered(), the route's own switch (all three CDP_ONRAMP_*
// settings), so while the route is off no surface names it.
//
// What each surface carries is an INSTRUCTION to ask for a link, never a
// minted link: a session token works once and expires in five minutes, so
// one is minted only when a caller POSTs for it, never per 402 or page view.
// The link funds the paying wallet for the rails it already pays on; nothing
// here is a new way to pay Agent402.
//
// The link is minted only for a wallet that signs the route's challenge (the
// wallet sign-in scheme), so every surface says to sign with the wallet
// (BUY_USDC_PROOF); none hands out a link a stranger could mint for an
// address they do not hold.
//
// Coinbase is named as a fact about where the link goes, in plain text: no
// logo, no "powered by", no partnership or endorsement wording (the CDP
// terms' public-statement and marks clauses). Coinbase's hosted page needs a
// Coinbase account (its docs), payment methods vary by country and Coinbase
// charges its own fees, so every surface that describes the buy says so in
// BUY_USDC_TERMS, and none says "card", "one step", "instant" or "free".
// (onramp-link, a paid tool on another Coinbase API, keeps "may ask".)
import { onrampConfig, ONRAMP_SESSION_PATH } from "./onramp-session.js";

export const BUY_USDC_GUIDE_SLUG = "buy-usdc";
export const BUY_USDC_GUIDE_PATH = `/guides/${BUY_USDC_GUIDE_SLUG}`;
/** The one line every page, index and package shows while the route is on. */
export const BUY_USDC_LINE = "Short on USDC? Get a one-time link to buy it on Coinbase.";
export const BUY_USDC_EXPIRES_SECONDS = 300;
/** What the buy is, on every surface that describes it: the account, fees and country caveats. */
export const BUY_USDC_TERMS = "Coinbase asks you to sign in to a Coinbase account, or to create one. Coinbase sells the USDC under its own terms and fees; whether you can buy, and how you pay, depend on where you live, and Coinbase's page decides that and any identity check it asks for.";
/** How a link is had: only for a wallet that signs for it (src/onramp-session.js). */
export const BUY_USDC_PROOF = "A link is made only for a wallet that proves it holds the address: the first POST answers a challenge message for that address, and you sign it with that wallet and POST it back with the signature.";

/** The CAIP-2 networks the route makes a link for, and the name it takes. */
export const ONRAMP_NETWORK_BY_CAIP2 = Object.freeze({
  "eip155:8453": "base",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana",
});
const SHAPES = Object.freeze({ base: /^0x[0-9a-fA-F]{40}$/, solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ });

/** True while the route is registered (the same three settings). */
export function onrampOffered(env = process.env) {
  return onrampConfig(env) !== null;
}

/** "base" | "solana" for a network the route serves, else null. Pure. */
export function onrampNetworkOf(caip2) {
  return typeof caip2 === "string" && Object.prototype.hasOwnProperty.call(ONRAMP_NETWORK_BY_CAIP2, caip2) ? ONRAMP_NETWORK_BY_CAIP2[caip2] : null;
}

const NOTE = `Funds the paying wallet for the rails it already pays on. POST this body: the answer (401) is a challenge message for this address; sign it with this wallet (EIP-191 on base, Ed25519 on solana) and POST {address, network, message, signature} within ${BUY_USDC_EXPIRES_SECONDS / 60} minutes. The answer's onrampUrl opens Coinbase's own page to buy USDC for this wallet's address; give it to the wallet's owner to open in a browser. The link works once and expires in ${BUY_USDC_EXPIRES_SECONDS / 60} minutes, so ask for one only when someone will use it. ${BUY_USDC_TERMS} Agent402 never receives the money and keeps no record of the address. Once the USDC arrives, sign a new payment.`;

/**
 * The `buyUsdc` block of one refused payment's 402: how to ask for a link for
 * the SAME wallet on the SAME network. Null while the route is off, for a
 * network it does not serve, or for an address that is not that network's
 * shape. The address is the requester's own payer, read from the request;
 * nothing here keeps it.
 */
export function buyUsdcOffer({ origin = "", caip2, address, env = process.env } = {}) {
  if (!onrampOffered(env)) return null;
  const network = onrampNetworkOf(caip2);
  if (!network || typeof address !== "string" || !SHAPES[network].test(address)) return null;
  return {
    label: "Buy USDC",
    method: "POST",
    url: `${String(origin || "").replace(/(?<!\/)\/+$/, "")}${ONRAMP_SESSION_PATH}`,
    contentType: "application/json",
    body: { address, network },
    signedBody: { address, network, message: "<challenge.message, unchanged>", signature: "<this wallet's signature of it>" },
    singleUse: true,
    expiresInSeconds: BUY_USDC_EXPIRES_SECONDS,
    note: NOTE,
  };
}

/** The same block in general terms, for payment.info (no payer in hand). */
export function buyUsdcGuide(origin = "", env = process.env) {
  if (!onrampOffered(env)) return null;
  const o = String(origin || "").replace(/(?<!\/)\/+$/, "");
  return {
    label: "Buy USDC",
    line: BUY_USDC_LINE,
    method: "POST",
    url: `${o}${ONRAMP_SESSION_PATH}`,
    contentType: "application/json",
    body: { address: "<the paying wallet's address>", network: "base or solana" },
    signedBody: { address: "<the same address>", network: "<the same network>", message: "<challenge.message, unchanged>", signature: "<the wallet's signature of it>" },
    singleUse: true,
    expiresInSeconds: BUY_USDC_EXPIRES_SECONDS,
    guide: `${o}${BUY_USDC_GUIDE_PATH}`,
    note: NOTE,
  };
}

/** The line as HTML (the guide linked), or "" while off. `link(href, label)` is the page's own helper. */
export function buyUsdcHtml({ link = (href, label) => `<a href="${href}">${label}</a>` } = {}, env = process.env) {
  return onrampOffered(env) ? `Short on USDC? ${link(BUY_USDC_GUIDE_PATH, "Get a one-time link")} to buy it on Coinbase.` : "";
}

/** The line as markdown, or "" while off. */
export function buyUsdcMarkdown(baseUrl = "", env = process.env) {
  return onrampOffered(env) ? `Short on USDC? [Get a one-time link](${String(baseUrl || "").replace(/(?<!\/)\/+$/, "")}${BUY_USDC_GUIDE_PATH}) to buy it on Coinbase.` : "";
}
