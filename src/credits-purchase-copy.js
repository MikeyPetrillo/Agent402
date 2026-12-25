// The public words of a credits top-up paid from a wallet
// (src/credits-purchase.js). Every surface that states them reads them here,
// and each is empty unless the route sells (creditsApiPurchaseOn): with the
// switch off the terms and the privacy policy read as they did before it.
import { creditsApiPurchaseOn, creditsDailyMaxCents, CREDITS_PURCHASE_PATH, CREDITS_PURCHASE_RETENTION_YEARS as PURCHASE_RETENTION_YEARS } from "./credits-sales.js";

/** The sentence by which a request with a key speaks for the key's holder. */
export const AGENT_AUTHORITY_SENTENCE = "By sending the request with a key you state that you are the key's holder or act with the holder's authority, and software that holds the key and pays acts for the holder.";
/** A wallet top-up is final, and what a refund request does with it. */
export const WALLET_TOPUP_FINAL_SENTENCE = "A top-up paid from a wallet is final: it is spent on calls and is not refunded on request, and a refund request on the key leaves that part of the balance on the key, which keeps working.";
/** The four cases a wallet payment is repaid in, and how. */
export const WALLET_TOPUP_REPAY_SENTENCE = "We repay a wallet payment only where it arrived and could not be added to the key, where it was a duplicate or made by mistake, where we stop operating the hosted service (the unspent part), or where the law requires it. We send a repayment by hand to the wallet address that sent the payment, in the same stablecoin, and not for more than was paid.";

/** The /terms paragraph, or "" while the route does not sell. */
export function creditsPurchaseTermsParagraph(env = process.env) {
  if (!creditsApiPurchaseOn(env)) return "";
  const limit = (creditsDailyMaxCents() / 100).toLocaleString("en-US");
  return `<p id="wallet-top-ups"><b>Topping up a key from a wallet.</b> A credits key bought for business use can be topped up
through our API (<code>POST ${CREDITS_PURCHASE_PATH}</code>) with one of the fixed packs, paid in stablecoins on Tempo at the pack's
price, with no fee. ${AGENT_AUTHORITY_SENTENCE} Each request accepts the current version of these terms for that purchase.
${WALLET_TOPUP_FINAL_SENTENCE} ${WALLET_TOPUP_REPAY_SENTENCE} Purchases paid from the same wallet count toward the daily
purchase limit of $${limit}, together with the key holder's other purchases. We check the paying wallet against sanctions lists
before adding credit, and again afterwards when the lists change; a payment from a listed wallet is not added to the key and is
handled as the law requires, and a key such a wallet paid into is frozen. This way of paying is not offered for a key billed in
New York, or for a personal-use key; topping up by card stays available. We keep the record of each wallet top-up for
${PURCHASE_RETENTION_YEARS} years.</p>`;
}

// The sentences of /terms that would stop being true of a balance topped up
// from a wallet, each with the words it reads while the route sells. Off, each
// returns its `off` text unchanged, so the page reads as it did.
/** After "refunded to the payment method that bought the key, and the key is disabled." */
export function creditsRefundRequestAside(env = process.env) {
  return creditsApiPurchaseOn(env)
    ? ` Where part of a balance was paid from a wallet, only the part bought at checkout is refunded this way: the part paid from a wallet stays on the key, and the key keeps working (see <a href="#wallet-top-ups">Topping up a key from a wallet</a>).`
    : "";
}
/** What happens to a purchase past the daily limit. */
export function creditsDailyLimitOutcome(env = process.env) {
  return creditsApiPurchaseOn(env)
    ? "a checkout purchase past that is refunded in full and issues no key, and a top-up paid from a wallet past it is refused before its payment is sent"
    : "a purchase past that is refunded in full and issues no key";
}
/** Where an unspent balance goes if the service stops. */
export function creditsWindDownRefundPhrase(env = process.env) {
  return creditsApiPurchaseOn(env)
    ? `any unspent prepaid balance is refunded to the payment method that bought it: a checkout payment to the method that paid, and the unspent part of a
wallet payment to the wallet address that sent it, in the stablecoin it paid with, sent by hand. Where a payment method can no
longer be credited, the amount is paid in the way the law requires`
    : `any unspent prepaid balance is refunded to the payment method that bought it, or, where that method can no
longer be credited, in the way the law requires`;
}

/** One sentence for an agent-facing document (/llms.txt, /agents.md, /how-to-pay), or "" while the route does not sell. */
export function creditsPurchaseAgentSentence(baseUrl, env = process.env) {
  if (!creditsApiPurchaseOn(env)) return "";
  return `A key bought there for business use can also be topped up by the software that holds it, with one fixed pack per request paid in stablecoins on Tempo over MPP: POST ${baseUrl}${CREDITS_PURCHASE_PATH} (the request and the answers: ${baseUrl}${CREDITS_PURCHASE_PATH}/setup). A top-up paid from a wallet is final and is not refunded on request.`;
}

/** The /privacy sentence (led by a space), or "" while the route does not sell. */
export function creditsPurchasePrivacySentence(env = process.env) {
  if (!creditsApiPurchaseOn(env)) return "";
  return ` For a top-up paid from a wallet through our API we keep the paying wallet's address and the addresses that signed for it,
  the transaction, the token and amount, the key topped up, the country the request came from, whether it came from New York,
  the terms version accepted, and the result and date of the sanctions check, for ${PURCHASE_RETENTION_YEARS} years.`;
}
