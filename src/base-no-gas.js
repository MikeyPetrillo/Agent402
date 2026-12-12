// The Base gas fact, one sentence for every surface that explains paying on
// Base (the /start and /base pages, llms.txt, the connector's payment.info, the
// README, the wiki and the agent402-client README; scripts/test-start-page.js
// reads each one).
//
// What makes it true: the x402 `exact` accept on Base (eip155:8453) sets no
// assetTransferMethod (src/payments.js), so @x402/evm signs the default EIP-3009
// transferWithAuthorization off chain, and the facilitator that settles it
// submits the transaction and pays its gas. It is scoped to `exact` because the
// `upto` scheme moves tokens through Permit2: a wallet's own approval is a
// one-time on-chain transaction, and without it a facilitator may sponsor a
// permit for each payment's amount (src/upto-gas-sponsoring.js).
// It is said of Base alone; each other rail states its own fee handling.
export const BASE_NO_GAS_SENTENCE = "On Base, an x402 exact payment is a signature (EIP-3009): the facilitator submits it and pays the gas, so the paying wallet needs only USDC, no ETH.";

// The same fact in a few words, for the one place size is held tight: its own
// line under the settlement chains of /llms.txt (scripts/test-front-door.js
// holds the file's size; each chain line stays chain, asset and CAIP-2 id,
// scripts/test-legal-claims.js).
export const BASE_NO_GAS_SHORT = "Base: an x402 exact payment needs no ETH.";

// The same fact for a newcomer (/start): no scheme, standard or facilitator
// named. The technical sentence stays on /base, /how-to-pay and the docs.
export const BASE_NO_GAS_PLAIN = "Your wallet needs only USDC on Base: you do not need ETH to pay fees.";
