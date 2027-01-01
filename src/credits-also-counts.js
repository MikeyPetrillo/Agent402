// "May not buy": the topics a tool counts under beside the one it is filed
// under. No imports, so the credits gate (src/credits.js), its topic reading
// (src/credits-categories.js) and any test can load it without a cycle.
//
// "Also counts under": a tool is filed under one topic on the site, and some
// plainly belong to a second one a holder may tick (a coin price is filed
// under live public data and is crypto all the same). For "May not buy" only,
// such a tool is refused when EITHER topic is ticked. Nothing here moves a
// tool on the site: its page, its directory and its category stay as filed.
// scripts/test-inner-tools.js holds that every slug and topic here exists.
const COIN_DATA = ["crypto-price", "crypto-market", "crypto-history", "crypto-trending", "crypto-global"];
const CHAIN_READS = ["usdc-balance", "tx-status", "gas-estimate", "ens-resolve", "wallet-balances", "onchain-sql", "onchain-sql-lean", "onchain-sql-v2", "onchain-sql-lean-v2", "onchain-sql-schema",
  "b20-token-info", "b20-new-tokens", "b20-memos", "b20-verify", "b20-activation-check", "x402-verify"];
const MADE_MEDIA = ["v1-images", "v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro", "v1-videos", "image-animate", "v1-videos-clip", "v1-videos-clip-lite", "image-animate-clip", "v1-audio-speech", "v1-embeddings", "v1-rerank"];
// Every chat route of the gateway, on each wire it is sold on: a model answering is AI.
const CHAT_TIERS = ["v1-chat-nano", "v1-chat-auto", "v1-chat", "v1-chat-pro", "v1-chat-premium", "v1-chat-metered"];
const CHAT_ROUTES = [...CHAT_TIERS, "v1-chat-grounded", ...["gemini", "messages", "responses"].flatMap((w) => CHAT_TIERS.map((t) => `${t}-${w}`))];
const MODEL_CALLS = ["llm", "llm-pro", "llm-premium", "second-opinion", "judge", "decisions"];
const CLOCK = ["timezone-convert", "date-format", "epoch-convert"];
const DATE_MATH = ["date-diff", "add-time", "business-days", "age"];
const WEB_READS = ["sitemap", "fetch-json"];
const MONEY_MATH = ["compound-interest", "loan-payment", "amortization", "npv", "irr", "black-scholes", "bond-price", "bond-ytm", "cagr", "sharpe-ratio", "annuity", "break-even", "effective-annual-rate", "gcd-lcm",
  "stats-summary", "correlation", "linear-regression", "moving-average", "outliers", "rsi", "forecast-naive", "forecast-ses", "forecast-holt", "forecast-holt-winters", "forecast-eval"];
// The two model topics, each way: a tool a model answers is refused when either is ticked.
const MODEL_WORK = ["embed", "embed-large", "image-gen", "image-gen-hd", "image-gen-premium", "judge-long-context", "moderate", "loop-gate", "transcribe", "transcribe-pro", "v1-audio-transcriptions", "v1-audio-transcriptions-pro", "tts-lite", "tts", "tts-hd"];
const MODEL_REPORTS = ["research", "research-pro", "research-max", "market-brief", "dossier", "dossier-max", "fund-report", "fund-report-max", "filing-report", "insider-report", "contractor-report", "recall-report", "ticker-pack", "linkedin-article",
  "domain-audit", "domain-audit-pro", "token-brief", "token-risk", "token-risk-pro"];
// The two date topics, each way.
const CLOCK_TOOLS = ["time", "time-convert", "cron-next", "duration", "relative-time", "log-timestamps"];
const CALENDAR = ["iso-week", "leap-year", "easter-date", "day-of-year"];
const WALLET_MONEY = ["testnet-fund", "onramp-link"];
const PAYMENT_CHAIN = ["b20-feature-id", "transfer-authorization", "x402-quote", "x402-audit", "x402-trending", "x402-market-pulse", "receipt-verify", "price-webhook"];
const WALLET_READS = ["wallet-balance", "wallet-transactions", "wallet-positions", "wallet-pnl", "wallet-transfers-multichain"];
export const ALSO_COUNTS_UNDER = Object.freeze(Object.fromEntries([
  ...COIN_DATA.map((s) => [s, ["crypto"]]),   // coin prices and markets, filed under live public data
  ...CHAIN_READS.map((s) => [s, ["crypto"]]), // reads of a chain, filed under payments or wallet operations
  ...MADE_MEDIA.map((s) => [s, ["ai"]]),      // images, video, speech and embeddings made by a model, filed under the LLM gateway
  ...CHAT_ROUTES.map((s) => [s, ["ai"]]),     // chat with a model, filed under the LLM gateway
  ...MODEL_CALLS.map((s) => [s, ["llm"]]),    // a model prompt or a model's verdict, filed under AI and compute
  ...DATE_MATH.map((s) => [s, ["date-time"]]), // date arithmetic, filed under time and scheduling
  ...WEB_READS.map((s) => [s, ["web"]]),      // reads of a site, filed under network and domains
  ...CLOCK.map((s) => [s, ["time"]]),         // time zone, date and epoch tools, filed under live public data or calendar and date math
  ...MONEY_MATH.map((s) => [s, ["math"]]),    // calculators, statistics and series forecasts, filed under live public data
  ...MODEL_WORK.map((s) => [s, ["llm"]]),     // embeddings, images, speech, transcripts and model verdicts, filed under AI and compute
  ...MODEL_REPORTS.map((s) => [s, ["ai"]]),   // reports and briefs a model writes, filed under the LLM gateway
  ...CLOCK_TOOLS.map((s) => [s, ["date-time"]]), // clocks, schedules and durations, filed under time and scheduling
  ...CALENDAR.map((s) => [s, ["time"]]),      // calendar facts, filed under calendar and date math
  ...WALLET_MONEY.map((s) => [s, ["crypto"]]), // funding a wallet, filed under wallet operations
  ...PAYMENT_CHAIN.map((s) => [s, ["crypto"]]), // onchain payment tooling, filed under payments and x402
  ...WALLET_READS.map((s) => [s, ["wallet"]]), // reads of one wallet, filed under crypto and onchain data
].map(([s, ids]) => [s, Object.freeze(ids)])));

/** The topics a tool counts under for "May not buy" beside the one it is filed under. */
export function creditsAlsoCountsUnder(slug) {
  return typeof slug === "string" && Object.hasOwn(ALSO_COUNTS_UNDER, slug) ? ALSO_COUNTS_UNDER[slug] : [];
}
