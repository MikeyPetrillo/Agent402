// Every place this deployment signs a transaction (or a request that moves
// money) with a key of its own, or tells a wallet of its own to pay, and where
// each reads the emergency stop (SIGNING_HALTED, src/signing-halt.js).
//
// scripts/test-signing-halt.js reads the served code (src/, facilitator/,
// services/, worker/, workers/) for every call that loads a key or signs, and
// fails when a file makes one this list does not name, or makes more of them
// than it names: a new signer is added here together with its check.
//
// `calls`: the key and signing calls the file makes, by name. `guards`: the
// functions that must read the stop in their own body. `none`: why a file that
// touches a key needs no stop.

/** A call that loads a signing key or signs, in code (never in text). */
export const SIGNING_CALL_RE = /(?<![\w$])(function\s+)?(privateKeyToAccount|mnemonicToAccount|hdKeyToAccount|mnemonicToSecretKey|createKeyPairSignerFrom\w+|createKeyPairFrom\w+|createWalletClient|toClientAvmSigner|toLocalAccount|fromSecret|fromSecretKey|fromSeed|createEd25519Signer|payInvoice|payLightningInvoice|signTransaction|signTypedData|signMessage|signAndSend\w*|signTransactionMessage\w*|sendRawTransaction\w*|sendTransaction\w*|writeContract|signTxn)\s*\(/g;

export const SIGNING_PATHS = Object.freeze({
  "src/x402-buyer.js": { what: "outside-seller purchases over x402 (EVM, Algorand, and Solana through the payload builder below)", calls: { privateKeyToAccount: 1, mnemonicToSecretKey: 2, toClientAvmSigner: 1 }, guards: ["payX402"] },
  "src/solana-buyer.js": { what: "the Solana payload an outside-seller purchase signs", calls: { createKeyPairSignerFromBytes: 1 }, guards: ["createSvmPaymentPayload"] },
  "src/tempo-buyer.js": { what: "outside-seller purchases on Tempo", calls: { privateKeyToAccount: 1 }, guards: ["payTempo"] },
  "src/tools/attest-kit.js": { what: "attestation writes on Base", calls: { privateKeyToAccount: 1, createWalletClient: 1, writeContract: 2 }, guards: ["ensureSchema", "attest"] },
  "src/mpp-subscriptions.js": { what: "subscription activations and renewals, whose network fee our key sponsors", calls: { privateKeyToAccount: 1 }, guards: ["defaultActivate", "activateFromCredential", "defaultChargePeriod"] },
  "src/mpp-sessions.js": { what: "session channels: opening, settling, closing and the sweep", calls: { privateKeyToAccount: 1 }, guards: ["mppSessionsOffered", "settleMppSessionChannel"] },
  "src/tempo-charge-sponsor.js": { what: "the network fee of a sponsored Tempo charge", calls: { privateKeyToAccount: 1 }, guards: ["chargeSponsorshipPause"] },
  "src/robinhood-relayer.js": { what: "our own settlement relayers on Robinhood Chain and Ink", calls: { privateKeyToAccount: 1, writeContract: 1, sendTransaction: 1, signTransaction: 1 }, guards: ["async verify", "async settle", "async function writeContractInner"] },
  "src/referral-settle.js": { what: "the signed requests that settle a referral sale", calls: { privateKeyToAccount: 1, signMessage: 1 }, guards: ["async function verify", "async function settle"] },
  "src/lightning-refunds.js": { what: "a Lightning refund, started by a person", calls: { payInvoice: 1 }, guards: ["sendLightningRefund"] },
  "src/lightning-wallet-remote.js": { what: "the request that tells the Lightning wallet service to pay", calls: { payInvoice: 1 }, guards: ["payInvoice"] },
  "services/lightning-wallet/app.js": { what: "the Lightning wallet service's own send (its own environment)", calls: { payInvoice: 1 }, guards: ["async function route"] },
  "facilitator/signer.js": { what: "our own Stellar facilitator's fee signer (its own environment; the stop is read in facilitator/index.js)", calls: { createEd25519Signer: 1 }, guards: [] },

  "services/lightning-wallet/spark-adapter.js": { none: "the wallet SDK's adapter; its one caller is app.js above", calls: { payInvoice: 1, payLightningInvoice: 1 } },
  "src/lightning-wallet.js": { none: "the test wallet, refused outside tests", calls: { payInvoice: 1 } },
  "src/referral-gate.js": { none: "checks at boot that the signer key parses", calls: { privateKeyToAccount: 1 } },
  "src/upstream-buyer-status.js": { none: "derives an address to read its balance", calls: { privateKeyToAccount: 2 } },
  "src/payee-totals.js": { none: "derives addresses to read past transfers", calls: { privateKeyToAccount: 1, createKeyPairSignerFromBytes: 1, mnemonicToSecretKey: 1 } },
});
