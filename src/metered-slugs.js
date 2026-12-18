// The slugs both catalog sweeps skip because their example answers spend a
// third-party key, a buyer wallet or an identity surface. Lives in src/ (not
// scripts/) so the running server can derive the count it publishes on
// /api/reliability from the same list the sweeps read; scripts/ is not shipped
// in the image. Keep in sync with the class of spend: adding a new keyed
// upstream means listing its slugs here (and skill packs resolve transitively,
// see meteredSkip below).
export const METERED_SLUGS = new Set([
  "attest",  // attest-kit.js: spends Base gas from the spending wallet, unset in CI
  // Databento equities: a query is billed by the bytes it returns and CI
  // holds no key on purpose, so an unkeyed sweep would 503 here and a keyed
  // one would spend on every push. Same rule as Brave and CoinGecko.
  "stock-quote", "stock-history",
  // CoinGecko's on-chain pool endpoints answer only to a key (401 keyless),
  // and CI holds none: these 503 on an unkeyed sweep. Offline coverage is
  // scripts/test-crypto-screens-kit.js.
  "dex-volume-board", "dex-pool-health",
  // Brave Search subscription
  "search", "search-lite", "search-news", "search-images", "search-videos", "answer", "multi-search",
  // Wikipedia opensearch: keyless, but a shared source read under a
  // per-minute ceiling (src/tools/wikipedia-suggest.js) that sweeps must not
  // spend; offline coverage is scripts/test-search-suggest-source.js.
  "search-suggest",
  "llm-context",      // Brave /llm/context - same subscription, billed per call
  // OpenAI
  "llm", "llm-pro", "llm-premium",
  "image-gen", "image-gen-hd", "image-gen-premium",
  "tts", "tts-hd", "tts-lite", "transcribe", "transcribe-pro", "transcribe-long",
  "dub", // dub-kit.js: the v1-chat gateway tier, then a tts tier, both in-process
  "redact-chat", // redact-chat-kit.js: redact's patterns, then the v1-chat gateway tier in-process
  "embed", "embed-large", "moderate",
  // OpenRouter gateway
  "v1-chat-nano", "v1-chat-auto", "v1-chat-grounded", "v1-chat", "v1-chat-pro", "v1-chat-premium", "v1-chat-metered",
  "v1-embeddings", "v1-rerank", "v1-images", "v1-audio-speech",
  "v1-chat-nano-messages", "v1-chat-auto-messages", "v1-chat-messages", "v1-chat-pro-messages", "v1-chat-premium-messages", "v1-chat-metered-messages",
  "v1-chat-nano-gemini", "v1-chat-auto-gemini", "v1-chat-gemini", "v1-chat-pro-gemini", "v1-chat-premium-gemini", "v1-chat-metered-gemini",
  "v1-audio-transcriptions", "v1-audio-transcriptions-pro",
  "v1-chat-nano-responses", "v1-chat-auto-responses", "v1-chat-responses", "v1-chat-pro-responses", "v1-chat-premium-responses", "v1-chat-metered-responses",
  // Calls the v1-chat gateway handler in-process — same OpenRouter key dependency.
  "pdf-summarize",
  "second-opinion", // second-opinion-kit.js: several models per call, same OpenRouter key
  "image-describe", // image-describe-kit.js: the same in-process v1-chat call, one per picture
  "summarize", // summarize-kit.js: the same in-process v1-chat call, on a page or a text
  // research-deep composites — fan out to grounded search + rerank + synthesis
  // over OpenRouter (503 without OPENROUTER_API_KEY), same key dependency.
  "research", "research-pro", "research-max",
  "dossier", "dossier-max",
  // fund-report composites — SEC 13F diff + grounded search + Opus synthesis
  // over OpenRouter (503 without OPENROUTER_API_KEY), same key dependency.
  "fund-report", "fund-report-max",
  // domain-audit composites — live probes + Opus synthesis over OpenRouter.
  "domain-audit", "domain-audit-pro",
  // recall-report - openFDA probes + Opus synthesis over OpenRouter.
  // contractor-report - USAspending.gov probes + Opus synthesis over OpenRouter.
  "contractor-report",
  "recall-report", "insider-report", "market-brief", "token-brief", "filing-report", "linkedin-article",
  // ticker-pack - runs the dossier + insider composites in-process.
  "ticker-pack",
  // token-risk composites - keyless probes + Opus synthesis over OpenRouter.
  "token-risk", "token-risk-pro",
  // Route-and-execute can buy external sellers
  "route-execute", "seller-payability", "route-execute-max", "route-execute-mid", "route-execute-plus", "route-execute-pro",
  // Flights buy from outside sellers (flights-kit.js).
  "flight-search", "flight-status",
  // Identity-bound (payment = identity)
  "memory-write", "memory-read", "memory-incr", "memory-cas", "memory-grant", "memory-revoke",
  "memory-grants", "memory-log", "memory-remember", "memory-recall", "memory-forget",
  "my-usage",
  "receipts",
  "audit-report",
  "feedback",        // feedback-kit.js: the verdict is bound to the wallet that paid for the rated call
  "judge",           // paid third-party judgment model; CI holds no key
  "judge-long-context", // the same model with its long context; CI holds no key
  "decisions",       // the same judgment on the OpenAI Decisions wire
  "decide",          // decision service + model calls; CI runs no decide service
  "decide-execute",  // runs plans and pays sellers; CI runs no decide service
  // X API v2 app-only bearer (per-post read billing) and the enrichment
  // providers - each lists only with its own key, and 503s without it.
  "x-search-recent", "x-user", "x-user-tweets", "x-tweet", "x-users-lookup",
  "hunter-domain-search", "hunter-email-finder", "hunter-email-verify", "hunter-company",
  "apollo-people-search", "apollo-org-enrich", "apollo-person-match",
  // OpenRouter Image + Video APIs (flat per-image / per-second upstream price).
  "v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro", "v1-videos", "image-animate", "v1-videos-clip", "image-animate-clip", "v1-videos-clip-lite",
  // Alchemy hard-require (compute units) — publicJsonRpc-backed tools stay IN
  "wallet-balance", "token-metadata", "token-price", "wallet-transactions",
  "asset-transfers", "wallet-transfers-multichain", "token-balances", "token-allowance", "tx-receipt",
  "block-receipts", "token-price-history",
  "nft-holdings", "nft-metadata", "gas-snapshot",
  "dex-pair", "dex-pool", "dex-quote",
  // token-traders-kit.js: getLogs and transaction reads on the keyed lane only.
  "token-top-traders",
  "nft-collection", "nft-floor",
  "l2-gas-comparison",
  // wallet-balances: the keyed EVM lane and the configured Solana RPC.
  "wallet-balances",
  // wallet-positions, wallet-pnl: archive reads and wide log ranges need the
  // keyed lane, which CI does not hold.
  "wallet-positions", "wallet-pnl",
  // stock-token-history reads the bars its background reader builds from
  // historical logs (the keyed lane or EVM_RPC_4663); CI runs no reader, and
  // with nothing stored and no reader it answers an uncharged 503
  // (scripts/test-stock-token-history.js covers it offline).
  "stock-token-history",
  // CDP (Coinbase Developer Platform keys). onchain-sql-schema is served from
  // a schema kept here and needs no key, so the sweeps drive it.
  "testnet-fund", "onramp-link", "onchain-sql", "onchain-sql-lean", "onchain-sql-v2", "onchain-sql-lean-v2",
]);

/** Pack slugs (the name after "skill-") whose advertised toolSlugs reach a
 *  metered slug: the sweeps skip those packs too. */
export function meteredPackSlugs(packs = []) {
  const out = new Set();
  for (const p of packs) if ((p.toolSlugs || []).some((t) => METERED_SLUGS.has(t))) out.add(p.slug);
  return out;
}

/** How many of a catalog's priced routes the sweeps skip as metered: the slug
 *  is in METERED_SLUGS, or it is a skill pack reaching one. Same rule as the
 *  sweep's excludeReason (scripts/test-non-metered-examples.js). */
export function meteredSkip(catalog = {}, packs = []) {
  const packsHit = meteredPackSlugs(packs);
  let metered = 0, total = 0;
  for (const [route, def] of Object.entries(catalog)) {
    if (!def || !def.slug) continue;
    // Priced routes only, as the sweeps scope themselves (price > 0).
    if (!(Number(String(def.price ?? "").replace(/[^0-9.]/g, "")) > 0)) continue;
    total++;
    const path = String(route).split(" ")[1] || "";
    const pack = def.slug.startsWith("skill-") ? def.slug.slice(6) : path.startsWith("/api/skill/") ? path.slice("/api/skill/".length) : null;
    if (METERED_SLUGS.has(def.slug) || (pack && packsHit.has(pack))) metered++;
  }
  return { metered, total };
}
