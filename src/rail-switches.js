// The payment rails a server can offer and the variables that turn each on.
// A table only (no reads, no imports), so the boot summary
// (src/rail-summary.js), /api/rails and the self-hosting pages'
// generated table (scripts/gen-self-host-docs.js) say the same thing.
//
// `variables` are the settings an operator sets to turn the rail on, in the
// order to set them; `also` are settings it reads once it is on. Names only:
// a value never appears here, in the log or in an answer. `quietWhenOff`
// marks a rail no public answer names while it is off (BNB Chain and
// Lightning: each rail's own rule, held by scripts/test-bnb-rail.js and
// scripts/test-lightning-listed.js); the boot summary and the
// operator's view still list it.
export const RAIL_SWITCHES = Object.freeze([
  { id: "x402", name: "x402 per-call payments", variables: ["WALLET_ADDRESS", "CDP_API_KEY_ID", "CDP_API_KEY_SECRET"], also: ["FACILITATOR_URL", "NETWORK", "PAYMENT_NETWORKS"], wiki: "Paying-with-x402", setup: "On whenever FREE_MODE is not true. A facilitator is the CDP key pair or FACILITATOR_URL." },
  { id: "pow", name: "Proof-of-work free tier", variables: ["POW_SECRET"], also: ["POW_DIFFICULTY"], wiki: "Paying-with-Compute", setup: "On with paid mode for the pure-CPU tools. Unset, POW_SECRET is random per boot, so a challenge does not outlive a restart." },
  { id: "bnb", name: "BNB Chain", variables: ["BNB_RAIL", "BNB_PAYMENT_TOKENS"], also: ["PAYMENT_NETWORKS"], wiki: "Payments-and-x402", setup: "BNB_RAIL=on, with BNB_PAYMENT_TOKENS naming the token.", quietWhenOff: true },
  { id: "gateway-batched", name: "Circle Gateway batched option", variables: ["GATEWAY_NANOPAYMENTS"], also: ["GATEWAY_NANOPAYMENT_NETWORKS"], wiki: "Circle-Gateway", setup: "GATEWAY_NANOPAYMENTS=on." },
  { id: "batch-settlement", name: "x402 payment channels", variables: ["X402_BATCH_SETTLEMENT_NETWORKS", "REDIS_URL"], also: ["X402_BATCH_SETTLEMENT_STORE"], wiki: "Sessions-and-Channels", setup: "X402_BATCH_SETTLEMENT_NETWORKS lists CAIP-2 networks; the channel store needs REDIS_URL." },
  { id: "mpp", name: "MPP on the same 402", variables: ["MPP_SECRET_KEY"], also: [], wiki: "Paying-with-MPP", setup: "MPP_SECRET_KEY set." },
  { id: "tempo", name: "Tempo settlement (MPP)", variables: ["MPP_SECRET_KEY", "TEMPO_API_KEY"], also: ["TEMPO_RECIPIENT_ADDRESS", "TEMPO_RELAY", "TEMPO_CURRENCY"], wiki: "Tempo", setup: "TEMPO_API_KEY set (or TEMPO_RELAY=off for direct settlement), with a receiving address." },
  { id: "mpp-sessions", name: "MPP sessions", variables: ["TEMPO_SESSION_OPERATOR_KEY", "MPP_SECRET_KEY", "STATE_DATABASE_URL"], also: ["MPP_SESSION_SLUGS", "REDIS_URL"], wiki: "Sessions-and-Channels", setup: "TEMPO_SESSION_OPERATOR_KEY names an operator key that is not the receiving address; needs MPP_SECRET_KEY and a durable store." },
  { id: "lightning-mpp", name: "Bitcoin over Lightning (MPP method)", variables: ["MPP_LIGHTNING", "LIGHTNING_WALLET_URL", "LIGHTNING_WALLET_SECRET", "LIGHTNING_NETWORK", "MPP_SECRET_KEY", "STATE_DATABASE_URL"], also: ["LIGHTNING_MIN_PRICE_USD"], wiki: "Lightning", setup: "MPP_LIGHTNING=on with the Lightning wallet service settings.", quietWhenOff: true },
  { id: "lightning-lnbtc", name: "Bitcoin over Lightning (x402 lnbtc)", variables: ["X402_LNBTC", "LIGHTNING_WALLET_URL", "LIGHTNING_WALLET_SECRET", "LIGHTNING_NETWORK", "MPP_SECRET_KEY", "STATE_DATABASE_URL"], also: [], wiki: "Lightning", setup: "X402_LNBTC=on with the same wallet settings, on mainnet.", quietWhenOff: true },
  { id: "lightning-l402", name: "Bitcoin over Lightning (L402)", variables: ["L402", "LIGHTNING_WALLET_URL", "LIGHTNING_WALLET_SECRET", "LIGHTNING_NETWORK", "MPP_SECRET_KEY", "STATE_DATABASE_URL"], also: [], wiki: "Lightning", setup: "L402=on with the same wallet settings.", quietWhenOff: true },
  { id: "cards", name: "Card checkout", variables: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"], also: ["STRIPE_PROFILE_ID"], wiki: "Card-Payments", setup: "STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. A self-hosted copy sells nothing by card until both are set: without the second a paid order is not delivered." },
  { id: "credits", name: "Prepaid credits", variables: ["CREDITS_SALES", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "CREDITS_GUARDS_FILE", "EMAIL_FROM", "RESEND_API_KEY"], also: ["CREDITS_GUARDS_JSON", "ZEPTOMAIL_TOKEN"], wiki: "Credits", setup: "CREDITS_SALES=on, with card checkout, a private limits table (CREDITS_GUARDS_FILE or CREDITS_GUARDS_JSON) with your own values, and a mail provider for the sign-in codes (EMAIL_FROM with RESEND_API_KEY or ZEPTOMAIL_TOKEN)." },
]);

/** The words every public surface uses for a rail that is switched off. */
export const RAIL_NOT_OFFERED = "not offered on this server";
