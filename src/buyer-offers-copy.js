// What a buyer's pages say about the offers that lower the cost of paying:
// the free first call, the returning-wallet price and the ways one payment
// covers many calls. /start, /pricing and /how-to-pay render these, so each
// page names the same offers in the same words.
//
// Every line reads the switch of the offer it names, and returns null (or
// leaves its row out) while that offer is off:
//   - the free first call: FIRST_CALL_ALLOWANCE (firstCallAllowanceOffer,
//     src/front-door.js: its tools and price cap from the live config);
//   - the returning-wallet price: RETURNING_WALLET_PRICE (returningWalletConfig,
//     src/returning-wallet.js: its percentage and bar from the live config);
//   - many calls: prepaid credits (creditsSalesEnabled), MPP sessions
//     (mppSessionOfferPublic), x402 payment channels (batchOfferPublic) and the
//     Circle Gateway batched option (gatewayOfferPublic), each from the live
//     offer; the Permit2 approval on the metered gateway is always served.
// No figure is typed here: prices, percentages, days and chains are read from
// the same config and offers the gates read.
import { firstCallAllowanceOffer } from "./front-door.js";
import { returningWalletConfig, WALLET_HINT_HEADER, WALLET_PROOF_HEADER } from "./returning-wallet.js";
import { creditsSalesEnabled, creditsPayShort } from "./credits-sales.js";
import { mppSessionOfferPublic, mppSessionsConfigured, MPP_SESSIONS_GUIDE_SLUG } from "./mpp-sessions.js";
import { batchOfferPublic } from "./batch-settlement.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { RAILS } from "./rails.js";
import { SUCCESS_ANSWER } from "./chargeable-answer.js";

const listOr = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} or ${xs[1]}` : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
const listAnd = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} and ${xs[1]}` : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const usd = (n) => { const s = String(Number(Number(n).toFixed(6))); return `$${(s.split(".")[1] || "").length >= 2 ? s : Number(n).toFixed(2)}`; };
const chainNames = (caip2s) => RAILS.filter((r) => caip2s.includes(r.caip2)).map((r) => r.name);

/** The free first call as one sentence, or null while the allowance is off
 *  or no listed tool takes it. */
export function firstCallLine(catalog) {
  const a = firstCallAllowanceOffer(catalog);
  if (!a) return null;
  return `A wallet that has never paid here gets its first EVM x402 call to ${listOr(a.tools)} (at or under ${a.maxPrice}) free while the daily allowance lasts.`;
}

/** The returning-wallet price as one sentence, or null while it is off. */
export function returningWalletLine() {
  const cfg = returningWalletConfig();
  if (!cfg.enabled) return null;
  const bar = cfg.minDaySpendUsd > 0
    ? `has paid here at least ${usd(cfg.minDaySpendUsd)} on each of ${cfg.minPaidDays} or more UTC days in the last ${cfg.windowDays}`
    : `has paid here on ${cfg.minPaidDays} or more UTC days in the last ${cfg.windowDays}`;
  return `A wallet that ${bar} is quoted ${cfg.discountBps / 100}% under list on x402 exact payments on EVM chains (never under a chain's price floor), when the request names it in ${WALLET_HINT_HEADER} with a signed ${WALLET_PROOF_HEADER} (agent402-mcp sends both).`;
}

/** The ways one payment covers many calls, in the order the pages list them:
 *  { key, title, text, href, label }. A row whose offer is off is left out. */
export function manyCallsOptions({ credits = creditsSalesEnabled() } = {}) {
  const rows = [];
  if (credits) rows.push({ key: "credits", title: "Prepaid credits", text: `One key, bought by ${creditsPayShort()}, pays each call from one balance with no signature per call, debited only on ${SUCCESS_ANSWER}.`, href: "/credits", label: "Credits" });
  const s = mppSessionOfferPublic();
  if (s) rows.push({ key: "mpp-session", title: "MPP sessions on Tempo", text: `One deposit in ${listOr(s.currencies)} on Tempo opens a payment channel; each later call sends a signed voucher, counted only on ${SUCCESS_ANSWER}.`, href: mppSessionsConfigured() ? `/guides/${MPP_SESSIONS_GUIDE_SLUG}` : "/docs/Sessions-and-Channels", label: "MPP sessions" });
  const ch = batchOfferPublic();
  if (ch) {
    const hours = Math.round(ch.idleRefundSeconds / 3600);
    const idle = hours >= 1 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${ch.idleRefundSeconds} seconds`;
    rows.push({ key: "x402-channel", title: "x402 payment channels", text: `On ${listAnd(chainNames(ch.networks)) || "the chains its 402 names"}, one USDC deposit into a channel, then a signed cumulative voucher per call, charged only on ${SUCCESS_ANSWER}; an idle channel's unused deposit is refunded after ${idle}.`, href: "/docs/Sessions-and-Channels", label: "Sessions and channels" });
  }
  const gw = gatewayOfferPublic();
  if (gw) rows.push({ key: "gateway", title: "Batched settlement through Circle Gateway", text: `On ${listAnd(chainNames(Object.keys(gw.networks))) || "the chains its 402 names"}, after one USDC deposit into Circle Gateway, each call is a signature against that balance, with no gas per call.`, href: "/docs/Circle-Gateway", label: "Circle Gateway" });
  rows.push({ key: "permit2", title: "One approval on the model gateway", text: "A one-time Permit2 approval for USDC on Base lets the metered gateway settle each call's actual usage plus the per-request fixed part the quote carries, under its quote, with no fixed tier to overpay into.", href: "/docs#gateway", label: "Model gateway" });
  return rows;
}
