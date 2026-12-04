// The USD a request actually paid on its chain, for the books and for refunds.
//
// The accept a buyer signs is priced per network (src/payments.js
// priceForNetwork: list or per-request quote, plus that network's premium,
// raised to its floor), so on a chain with a premium or a floor the amount that
// moved is more than the route's list price. A sale, a hang-up debt or a
// charged-failure debt booked at the list price would understate revenue and
// under-refund the buyer by the difference. This module answers the paid amount:
//
//   1. a metered settle's actual amount (the upto meter's X-Metered-Usd), as is;
//   2. else, on an EVM rail, the amount the buyer SIGNED (EIP-3009
//      authorization.value, which the facilitator verifies equals the
//      requirement), in the rail's stablecoin units;
//   3. else the gated price run through the same priceForNetwork that priced
//      the accept (Solana, Stellar, Algorand carry no readable amount here).
//
// On a network with neither a premium nor a floor every branch answers the
// gated price unchanged, so those rows are exactly what they were.

import { priceForNetwork } from "./payments.js";
import { decodePaymentHeader } from "./payment-header.js";

// Every EVM rail we offer settles a 6-decimal stablecoin (USDC, USDG).
export const EVM_STABLE_DECIMALS = 6;

const usdString = (n) => "$" + Number(n).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
const num = (s) => { const v = Number(String(s ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(v) ? v : NaN; };

/** The USD an EVM exact payment signed for, or null when the header carries
 *  no readable EIP-3009 amount for that network. */
export function signedEvmAmountUsd(paymentHeader, caip2, decimals = EVM_STABLE_DECIMALS) {
  if (!paymentHeader || !String(caip2 || "").startsWith("eip155:")) return null;
  try {
    const p = decodePaymentHeader(paymentHeader);
    const net = p?.accepted?.network ?? p?.network ?? null;
    if (net && net !== caip2) return null;
    const v = p?.payload?.authorization?.value;
    if (!/^[0-9]{1,30}$/.test(String(v ?? ""))) return null;
    const usd = Number(BigInt(String(v))) / 10 ** decimals;
    return Number.isFinite(usd) && usd > 0 ? usd : null;
  } catch { return null; }
}

/** The USD this request paid. `basePriceUsd` is the gated price (list or the
 *  request's quote); `caip2` the settling network; `meteredUsd` the upto
 *  meter's settled amount when there is one. */
export function paidPriceUsd({ basePriceUsd, caip2 = null, meteredUsd = null, paymentHeader = null, priceFor = priceForNetwork } = {}) {
  const metered = Number(meteredUsd);
  if (Number.isFinite(metered) && metered > 0) return metered;
  const base = Number(basePriceUsd);
  const signed = signedEvmAmountUsd(paymentHeader, caip2);
  if (signed !== null) return signed;
  if (!caip2 || !(base > 0)) return Number.isFinite(base) ? base : 0;
  const priced = num(priceFor(usdString(base), caip2));
  return Number.isFinite(priced) && priced > 0 ? priced : base;
}

/**
 * The token an x402 payment paid in and its amount in base units, for the
 * sales ledger's asset and token_amount columns: an `exact` payment's
 * accepted asset and the amount it signed (EIP-3009 value or Permit2
 * permitted amount, which verify holds equal to the accepted amount); any
 * other scheme (upto, a channel) only when the settle receipt names the
 * amount settled. Null when unreadable. Never read into a USD figure. Pure.
 */
export function paidTokenOf(paymentHeader, settleReceipt = null) {
  if (typeof paymentHeader !== "string" || !paymentHeader || paymentHeader.length > 65536) return null;
  try {
    const p = decodePaymentHeader(paymentHeader);
    const a = p?.accepted;
    const asset = typeof a?.asset === "string" && /^[A-Za-z0-9:_\-]{1,128}$/.test(a.asset) ? a.asset : null;
    if (!asset) return null;
    const uint = (v) => (/^[0-9]{1,78}$/.test(String(v ?? "")) ? String(v) : null);
    if (a?.scheme === "exact") {
      const signed = uint(p?.payload?.authorization?.value) ?? uint(p?.payload?.permit2Authorization?.permitted?.amount) ?? uint(a?.amount);
      return signed ? { asset, amount: signed } : null;
    }
    let settled = null;
    if (typeof settleReceipt === "string" && settleReceipt) {
      try { settled = uint(JSON.parse(Buffer.from(settleReceipt, "base64").toString("utf8"))?.amount); } catch { settled = null; }
    }
    return settled ? { asset, amount: settled } : null;
  } catch { return null; }
}

/**
 * The address an x402 payment paid, for a signed receipt: on an EVM rail the
 * recipient the buyer signed (EIP-3009 `to`, or a Permit2 witness's `to`),
 * which verify holds equal to the requirement's payTo; else the accepted
 * payTo of a v2 payment, which the paywall matches field for field against
 * its own offer before it verifies. Null when neither is there: a v1 header's
 * accepted payTo is matched by nothing, so it is never read. Read only where
 * the payment settled. An EVM address is lowercased, any other kept as it is.
 */
export function paidToOf(paymentHeader) {
  if (typeof paymentHeader !== "string" || !paymentHeader || paymentHeader.length > 65536) return null;
  try {
    const p = decodePaymentHeader(paymentHeader);
    const p2 = p?.payload?.permit2Authorization;
    const signed = p2 && typeof p2 === "object" ? p2.witness?.to : p?.payload?.authorization?.to;
    const to = signed ?? (p?.x402Version === 2 ? p?.accepted?.payTo : null);
    if (typeof to !== "string" || !/^[A-Za-z0-9]{20,128}$/.test(to)) return null;
    return /^0x[0-9a-fA-F]{40}$/.test(to) ? to.toLowerCase() : to;
  } catch { return null; }
}

/** The network a payment header pays on (v2 `accepted.network`, v1
 *  `network`), lowercased, or null. Read after the gate verified the header,
 *  so it is the network the facilitator verified. */
export function paymentHeaderNetwork(paymentHeader) {
  if (typeof paymentHeader !== "string" || !paymentHeader || paymentHeader.length > 65536) return null;
  try {
    const payload = decodePaymentHeader(paymentHeader);
    const network = payload?.accepted?.network ?? payload?.network ?? payload?.payload?.network;
    return typeof network === "string" && network ? network.toLowerCase() : null;
  } catch { return null; }
}

/** What a hang-up forgiveness ticket holds: the charge this request would
 *  settle on its own chain (the signed amount on an EVM rail, else the gated
 *  price through that chain's premium and floor), never the list price. */
export function ticketPriceUsd({ basePriceUsd, paymentHeader = null, priceFor = priceForNetwork } = {}) {
  return paidPriceUsd({ basePriceUsd, caip2: paymentHeaderNetwork(paymentHeader), paymentHeader, priceFor });
}

/** The metered quote the buyer saw on `caip2`: the request's quote through the
 *  same chain premium and floor that priced that accept, so a settled amount
 *  is compared against the ceiling that chain actually offered. */
export function quotedOnNetworkUsd(quoteUsd, caip2, priceFor = priceForNetwork) {
  if (quoteUsd == null || quoteUsd === "") return null;
  const q = Number(quoteUsd);
  if (!Number.isFinite(q)) return null;
  if (q <= 0 || !caip2) return q;
  const priced = num(priceFor(usdString(q), caip2));
  return Number.isFinite(priced) && priced > 0 ? priced : q;
}
