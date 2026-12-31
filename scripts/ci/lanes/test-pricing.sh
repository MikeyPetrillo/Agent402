# Test list for the test-pricing lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-pricing N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (128 scripts, one process each)
# Moved here from test-unit-a (2026-08-25 rebalance): the pricing lane was
# one 4.5-minute test; with that test bounded (see countTokensBounded in
# llm-gateway-kit.js) it had four minutes of headroom.
# Deterministic correctness proofs run FIRST - a flaky live upstream
# (e.g. data.gov downtime) must never mask whether the tools actually work.
# Macro-kit tests (Treasury yield curve, debt + avg rates, ECB FX series, World Bank - live keyless APIs)
t node scripts/test-macro-kit.js
# No macro tool serves FRED data; us-macro-series and the computed tools read BLS, the New York Fed and Treasury; third-party series screened by their notes (offline)
t node scripts/test-fred-terms.js
t node scripts/test-fred-series-sources.js
# H.6, H.10 and H.15 read from each release's own XML file: extracts match the retired packages' rows; entity declarations, oversize members and series refused (offline)
t node scripts/test-frb-release-files.js
t node scripts/test-bls-run-cap.js
t node scripts/test-macro-computed-sources.js
# Open-Meteo answers carry the credit with links to Open-Meteo and the CC BY 4.0 licence; fema-disasters carries the OpenFEMA disclaimer, endpoint and access date (stubbed upstream - offline)
t node scripts/test-source-credits.js
# name-records: recorded facts only (no copyright status, owned-by or verdict wording), USPTO credit beside every USPTO link, Commons SHA-1 match, capped list fields, 429/outage are 5xx (stubbed upstream - offline)
t node scripts/test-name-records.js
# World Bank license check and credit; Open Food Facts credit, contact User-Agent and pace; country-info ODbL notice and /data/countries.json (stubbed upstream, booted server)
t node scripts/test-open-data-terms.js
# MPP dual-stack shim (real mppx client buys over WWW-Authenticate/Authorization wire; single settle; x402 pass-through; HMAC tamper - offline)
t node scripts/test-mpp-shim.js
# MPP evm EIP-712 domain fallback (a wrong-domain credential is refused locally, its 402 carries no challenge so the client takes x402, healthy clients untouched - boots a paid
t node scripts/test-mpp-evm-domain.js
# MPP offers by client: a python-httpx 402 carries no Payment challenge (x402 header and body unchanged), X-Payment-Offers: mpp restores them, an MPP credential is never gated, every other client's 402 unchanged on every route (boots a paid server three times, offline)
t node scripts/test-mpp-offer-gate.js
# Report products' free probe stage + the pure handler helpers it feeds
t node scripts/test-report-probes.js
# Known-answer runner, offline against a stub (scoring, spend cap refusal, drop detection, 0600 state); the runner itself spends and never runs in CI
t node scripts/test-known-answer-run.js
# Checkout rate limit runs BEFORE the body parser (a malformed body used to 400 at the parser and be counted against nothing) - boots a server, offline
t node scripts/test-checkout-limiter.js
# Client address behind the CDN proxy: CF-Connecting-IP only from a CDN peer and only when valid, IPv4 and IPv6, a forged header never mints a limiter bucket (boots a server, offline)
t node scripts/test-cdn-client-ip.js
# Trust proxy: TRUST_PROXY_HOPS unset trusts no forwarded hop (a spoofed X-Forwarded-For never mints a limiter bucket, boot warning names the variable), 1 behaves as behind the edge
t node scripts/test-trust-proxy.js
# FREE_MODE holds no paid fact: a forged payment header names no wallet on the identity-bound routes, and a paid server answers a FREE_MODE sibling's job 404 (boots a FREE_MODE and
t node scripts/test-free-mode-isolation.js
# A refused payment says WHY on the 402 (the vendor answers a bare {} and drops the reason; one client looped ~9/min for 12h) - boots a paid server, offline
t node scripts/test-payment-reject.js
# An x402 header that did not decode: its coarse shape (closed words, never the value); raw JSON or a percent-escaped copy read only when it holds a well-formed payment; a standard header untouched
t node scripts/test-payment-header-shape.js
# A v1-era client names the price maxAmountRequired; x402 v2 deep-equals the echoed accepts block, so that one rename made a correct payment unmatchable - boots a paid server, offline
t node scripts/test-x402-v1-accepts.js
# The 402 JSON body carries the same PaymentRequired object as the PAYMENT-REQUIRED header
t node scripts/test-payment-required-body.js
# The 402 asks the catalog price whatever price-shaped fields the caller sends, and a payment on other terms never reaches the facilitator (boots a paid server, offline)
t node scripts/test-price-from-catalog.js
# The compact PAYMENT-REQUIRED header (X-Payment-Compact: 1 or an aiohttp User-Agent): under 7,500 bytes on every route, Bazaar extension and resource untouched, a stock client pays from it, the default header byte-identical (boots a paid server twice, offline)
t node scripts/test-payment-required-compact.js
# The three-line front door leads /llms.txt, /agents.md, the MCP server.describe answer and the unpaid 402 body; /llms.txt keeps one clause per machine surface and stays under 16,384 bytes on a boot with production's switches
t node scripts/test-front-door.js
t node scripts/test-discovery-guidance.js
t node scripts/test-hero-descriptions.js
# HEAD paywall bypass closed (HEAD on paid GET routes 402s with challenges + empty body; free surfaces untouched - offline)
t node scripts/test-head-paywall.js
# Anthropic SDK base-URL alias (/v1/<tier>/v1/messages) + 1 MB body limit on the metered routes (boots a paid server, offline)
t node scripts/test-messages-sdk-alias.js
# Price by model: a flat route's 402 quotes the named model's home tier (x402 + Tempo), and only that payment is served as that tier (boots a paid server, offline)
t node scripts/test-price-by-model.js
# TTS quoted per request: the 402 on each chain, Tempo, settlement and the credits hold all read the quote for the text; over-cap refused before any spend; the price surfaces carry
t node scripts/test-tts-quote-paid.js
# Long-context judgment on a booted paid server: the 402 asks the body's quote, a short body's payment cannot pay for a long one, the header reaches the upstream on that route only (offline, stub facilitator)
t node scripts/test-judge-long-context-paid.js
# Every quoted route states one floor: /api/pricing, /openapi.json, /llms-full.txt and the 402's smallest quote agree (paid boot, stub facilitator).
t node scripts/test-quoted-from-price.js
# A quoted route's 402 speaks of the caller's own request: its price, what the quote read from the body, and a resend-this-request call with no example body; the Bazaar extension keeps the example (paid boot, stub facilitator).
t node scripts/test-quoted-402-own-request.js
# One image's input tokens by model family equal the provider's published rule (tile, patch budget, high-resolution), and the prompt estimate moves by that figure per image (offline)
t node scripts/test-image-input-tokens.js
# What a model call carries upstream about the buyer: a chat body's own identity fields are not forwarded, the one derived id is a keyed digest holding no wallet, address or credential, and the direct upstream gets none (offline)
t node scripts/test-upstream-buyer-identity.js
# Bundle products: price derived per unit from the leg tools by the pack rule, quote capped, inputs refused before any read, computed rows, no partial 200 (offline, legs stubbed)
t node scripts/test-bundle-products.js
t node scripts/test-batch-kit.js
# REFERRAL_SLUGS has one reader, normalized like the /ref gate, and no file reads it directly (offline)
t node scripts/test-referral-slugs.js
# Every tool that reaches an effect sink (a faucet, a chain write, a kept store) is on the lasting-effect list or reviewed (offline)
t node scripts/test-lasting-effect-guard.js
# Wholesale surface: v1 fields and error codes pinned, reliability bounded and honest, prices are the public ones, no licensed data listed, errorCode on tool errors (boots FREE_MODE, offline)
t node scripts/test-wholesale.js
# The holiday data credit and the wholesale compute family source say what is held.
t node scripts/test-attribution-wording.js
# Real sample reports: fixtures are finished reports, pages indexable with own title/JSON-LD, /reports links them, sitemap carries them (boots FREE_MODE, offline)
t node scripts/test-sample-reports.js
# openFDA 404 = no matches, an empty result: recall-report must not 502 on it (offline)
t node scripts/test-recall-nomatch.js
# Federal contractor report: inputs, six award searches with no DUNS or address kept, fenced records, refusals before the model, product wiring (offline)
t node scripts/test-contractor-report.js
# The contractor report switch: off (default) unlisted on every surface, unsold, 503 not-offered with no payment challenge; on, listed and served (offline)
t node scripts/test-contractor-report-switch.js
# Form inboxes: refusal lists with controls, sealed bot-check secret, posts, reads, CSV, deletion, takedown, records hold, retention, digest, file store, routes (offline)
t node scripts/test-form-inbox.js
# The form inbox switch on booted servers: off unlisted and 503 everywhere; on, its example answers; paid mode takes a credits key only (offline)
t node scripts/test-form-inbox-switch.js
# Form inbox webhooks: https only, the fetch guard at create and send, the price webhooks' signature, masks kept, retries by the sweep, 410 off, queue and in-flight bounds (offline)
t node scripts/test-form-inbox-webhook.js
# Free email alerts engine: double opt-in, signed links, change-only daily email, caps (offline)
t node scripts/test-free-alerts.js
t node scripts/test-free-alert-probes.js
t node scripts/test-email-status.js
# Alert routes end to end on a booted server: confirm / unsubscribe / stop pages render (the engine test could not see a 500 here)
t node scripts/test-alerts-routes.js
# The newsletter: double opt-in, one answer, an issue sent once (stub sender), and where its form is drawn.
t node scripts/test-newsletter.js
t node scripts/test-newsletter-pages.js
# The weekly seller note: off by default, owner-only form, double opt-in, counts with a floor and no caller or words, one note a week, unsubscribe at once, the newsletter's caps (stub sender, offline)
t node scripts/test-seller-weekly-note.js
# Post-purchase follow-ups: two emails at most, stoppable, failure notice (offline)
t node scripts/test-followups.js
# Erasure on request, file backend: erase-subject.js removes an address from every file store that holds one (alerts, follow-ups, a leftover weekly digest file, card and MPP
t node scripts/test-erase-subject.js
# Server-side tweet queue: one post per clock hour oldest first, recorded before it is sent (a killed child never re-sends), two processes post once, drops past the window, an
t node scripts/test-tweet-queue.js
# Images in the post queue: uploaded before the item is claimed, a missing or refused one holds its post and never the others, a restart or a second container posts once, the operator route and its command (stub X).
t node scripts/test-tweet-queue-images.js
# tweet.js media upload: --upload-only honors DRY_RUN=1 and --dry-run (no request at all), a refused STATUS read while a video processes is exit 2 with the status (stub fetch
t node scripts/test-tweet-cli.js
# Public reports: buyer toggle by session id, unguessable public id, indexable page, revocable (boots FREE_MODE)
t node scripts/test-public-reports.js
# House style on every report tier: no em/en dashes in delivered copy (offline)
t node scripts/test-house-style.js
# Domain audit inputs round 2: DKIM by MX provider, DNS-host feasibility, advisory cross-origin headers, www twin (offline)
t node scripts/test-domain-audit-inputs.js
# Dev shortlinks (/claude, /cursor, ...) + the /install script (boots a free server)
t node scripts/test-shortlinks.js
# Retired catalog routes answer 410 with the replacement, never the guessed-slug 404 (boots a free server)
t node scripts/test-retired-routes.js
# Who hits us: per-request classes, the crawler rule, repeat-buyer memory, the operator read (boots a free server)
t node scripts/test-traffic-classifier.js
# AI agents and crawlers as named traffic classes (src/ai-agents.js): classing, page reads, bounded per-agent rollups, the 30-day operator trend
t node scripts/test-ai-traffic.js
# Hourly budget on unpaid price checks per client: 429 past it, never for payments, named indexers, our probes or discovery (boots paid + FREE_MODE servers, offline)
t node scripts/test-unpaid-quote-budget.js
# An address that paid is not held to the unpaid-quote limiters for the trust window; free calls, 4xx and unverified headers still count (paid boot, stub facilitator)
t node scripts/test-paid-quote-trust.js
# A rejected payment is answered in the buyer's terms (balance vs stale authorization) on the 402 (offline)
t node scripts/test-verify-hint.js
t node scripts/test-verify-hint-live.js
# A refused payment resent before its 402's write completes is refused again, never held as a replay
t node scripts/test-replay-release-at-end.js
# A Solana wallet with no USDC account or too little USDC is told to fund it
t node scripts/test-svm-funding-refusal.js
# The Solana structure check: every client shape the reference facilitator verifies reads null, only what cannot settle is named, and observe serves every payment (boots paid servers - offline)
t node scripts/test-svm-structure-check.js
# A top paying buyer's failed paid calls raise topBuyerFailures within minutes, word only in public
t node scripts/test-top-buyer-failures.js
# Buyer scorecard: monthly outside wallets, returning and multi-day wallets, calls and USD by network from the sales ledger; our wallets and test traffic left out, "<3" buckets, no
t node scripts/test-scorecard.js
# A verify refused for lack of funds names its class, the amount and the asset on every rail, and its log line carries the slug and a short payer (offline)
t node scripts/test-verify-refusal-reason.js
# Settle-failure breaker on EVERY wallet-only tool (paid boot, stub facilitator verifies then refuses to settle)
t node scripts/test-paid-settle-breaker.js
# onchain-sql queries per call on a booted server
t node scripts/test-onchain-sql-queries-route.js
# onchain-sql paid on Solana with the keyed CDP facilitator client at its production URL: a query leaves within 300 ms of its own verify answer and is served beside other facilitator traffic; an unreadable 200 is an unsettled 502 (paid boot, CDP origin answered by the test, offline)
t node scripts/test-onchain-sql-paid-path.js
# onchain-sql refuses a table the query service does not hold, an unprefixed table, a second statement or too many JOINs before any query is sent; valid shapes are sent once and served as before (FREE_MODE boot, CDP origin answered by the test, offline)
t node scripts/test-onchain-sql-local-refusals.js
# Refund debts for sales named by settle tx: dry by default, ledger row decides payer and price, skips named, idempotent, operator only (FREE_MODE boot, seeded ledger)
t node scripts/test-refund-backfill-sales.js
# Algorand leaves sub-cent 402s while the facilitator's sponsored sub-cent allowance is spent; a quota refusal is never the buyer's (paid boot, stub facilitators + stub sponsorship status)
t node scripts/test-avm-subcent-offer.js
# Every route's 402 payTo equals the payee /.well-known/x402 declares for it (payToByRoute for the router tiers); spending-wallet addresses set and unset (two paid boots, stub facilitator)
t node scripts/test-payto-by-route.js
# Every skill pack's Algorand accept matches the requirement the paid request rebuilds
t node scripts/test-skill-pack-avm-match.js
# The Algorand buyer pays a seller on the legacy network id (full genesis hash): folded inside the scheme, the seller's own accept echoed (offline, stub algod)
t node scripts/test-avm-buyer-legacy-network.js
# Router dispatch eligibility, labelled: one function for the resolver's Base gate and every public row (offline)
t node scripts/test-dispatch-eligibility.js
# The router's buyer on every EVM chain SOR_EVM_CHAINS enables
t node scripts/test-evm-buyer-chains.js
# The unproven-seller tier on the other EVM router chains: off until listed, own ceiling, shared daily caps, label and payer (offline, one free-mode boot pair)
t node scripts/test-evm-unproven-chains.js
# Routes that sell personal data about individuals stay listed and are never ranked, labeled eligible or paid; worker thread agrees (in-process pool + a free boot, offline)
t node scripts/test-router-people-data.js
# The people-data judge on the buy path: asked only for a people-adjacent listing the rule passed, adds refusals only, the rule stands when it gives no answer (offline, stubbed)
t node scripts/test-router-people-judge.js
# An outside answer holding a person's data is never handed on: 502 (never settled), echoes of the request never a hit, the seller barred and stored after two distinct payers, the event without the answer; general business contacts delivered; 100k hostile answers in linear time; the operator's unbar route (offline, stub payer, one free boot)
t node scripts/test-router-people-delivery.js
t node scripts/test-router-pending-answer.js
# A lead list worded as company data: each listing passes the rule on its words, the judge is asked where its words touch people, and the delivery check withholds every such answer uncharged (offline)
t node scripts/test-router-people-company-worded.js
# Sellers whose terms forbid passing their data on stay listed and are never labeled eligible or paid, on any chain (synthetic digests, offline, one free boot)
t node scripts/test-router-listed-only.js
# Licensed market data (stock, option and currency-market prices) stays listed and is resold only from a seller on the operator's clearance list, which ships empty; the stock tools' refusal points to the directory (offline)
t node scripts/test-licensed-market-data.js
# The licensed market data rule on listings shaped like the index's, classed by hand: exchange, vendor and unclear rows stay listed only, the rows it sets aside and keeps are pinned by count, a listing that says both stays in, a restricted venue is never lifted (offline fixture)
t node scripts/test-licensed-market-data-rows.js
# The operator clears licensed market data one seller or one route at a time: both lists ship empty, a route digest clears that method, origin and path and no other route of its seller, never a restricted venue, the helper prints the digests the server matches, and a seller that states a source and terms in every field is still listed only (offline)
t node scripts/test-licensed-market-data-clearance.js
# The personal-data classifier refuses everything the frozen main copy refused, except a phrase a list separator parts outside brackets or a lookup reached only through a tag; reported bypasses, a person-data output fuzz, the owner's buyable listings, denied owner outputs, linear time (offline, seeded corpus)
t node scripts/test-route-category-differential.js
# The personal-data rule and the hand-off families against real outside listing texts, scrubbed: every verdict frozen, every difference from main reviewed (offline fixture)
t node scripts/test-route-category-corpus.js
# The raw-text gate before the category patterns never skips text the normalized gate would pass (offline)
t node scripts/test-route-category-gate.js
t node scripts/test-unproven-lane-labels.js
# seller-trust and seller-dossier report both router lanes (proven, Base unproven) from the per-route verdicts, through their routes (FREE_MODE boots, seeded index, ceiling on and off)
t node scripts/test-seller-trust-lanes.js
# USDC EIP-712 domain truth per chain: table pinned to payments.js + @x402/evm, wrong-name accepts refused (offline)
t node scripts/test-evm-usdc-domain.js
t node scripts/test-direct-transfer-seller.js
# Shared-wallet settlement evidence counts only where the live 402 pays: fake leaderboard row + fake 402s, call sites pinned (offline)
t node scripts/test-sor-payto-binding.js
# The router's own purchases are never a seller's proof: merchant SQL excludes our wallets, Bazaar figures reduced by the purchase record, Solana credit rule, payers 0 refuses (offline)
t node scripts/test-router-purchases.js
# Operator-listed shared payTo wallets credit nobody: the rule, the persisted store, and the lever on a booted free server across a restart
t node scripts/test-shared-paytos.js
# Self-funded payers are not settlement evidence: ordered funding read, refunds kept, circular wallets' Bazaar figures ignored, end-to-end scan against a stub Bazaar + RPC (offline)
t node scripts/test-seller-funding.js
# The funding reader's calls stay bounded and fall away with 1 to 200 heavy payTos: the real scan, refresh after refresh, against a stub Bazaar + RPC (offline)
t node scripts/test-funding-read-budget.js
# In-flight composites are cut off on SIGTERM: scope wrapper + fetch signal + shutdown seam (offline)
t node scripts/test-drain-abort.js
# Solana SPL leaderboard: batched credits scan, primed gate, payTo list, ranking, persistence (offline stub RPC)
t node scripts/test-solana-leaderboard.js
# Solana board scans survive a restart: cursors checkpointed mid-scan and on drain, next boot resumes without re-reading, newest stored cursors adopted, a read failing scan after
t node scripts/test-solana-leaderboard-checkpoint.js
# Solana history reads public RPC first: keyed lane on 429/timeout/null, identical board, throws when every lane is down, pacing, counters (offline stub RPCs)
t node scripts/test-solana-history-rpc.js
# An owner's Solana token accounts read in one place: the scan while a lane serves it, the associated account on a lane that does not, every site through the helper (offline stub RPCs)
t node scripts/test-solana-token-accounts.js
# The Solana activity scan resumes from its state (one process and across a restart), queues for the public lane, and keeps the keyed fallback inside the day's background share
t node scripts/test-solana-activity-resume.js
# Two boots on one store: the second serves a wallet's chart from its stored scan state with no transaction read
t node scripts/test-solana-activity-restart.js
# The revenue view's window scans resume from their stored state: the same answer as a full scan after the head moves, the window slides, a reorganized tail, a lost range; untrusted states read in full (offline stub RPC)
t node scripts/test-revenue-window-resume.js
# The EVM activity charts' scan state survives a restart: one page instead of the window, the same chart as a cold scan, far end continued, bounds, /privacy (offline stub RPC)
t node scripts/test-evm-activity-store.js
# Two boots on one store against a stub chain set: the second resumes the charts, the window scans, the ledger and the board instead of reading chain history again (calls counted by caller)
t node scripts/test-evm-boot-resume.js
# Base board keeps its read log window: identical board to a full read across head advances, new/returning wallets, failed reads, restart, store mismatch, row cap, switch (offline stub RPC)
t node scripts/test-leaderboard-log-cache.js
# Base board log cache at the row cap: kept rows folded by index (identical order to a full read), only changed segments re-hashed and saved, no stale digest after any invalidation,
t node scripts/test-leaderboard-log-cache-scan.js
# Recent EVM getLogs public-first: complete-answer guard (own head, filter match), fallback on error/range cap/behind head/timeout/429, skips, rollback, ledger rows identical
t node scripts/test-evm-logs-rpc.js
# accepts[0].outputSchema on the 402: pure header rewrite + mount order (offline)
t node scripts/test-accept-output-schema.js
# OWN LANE on purpose. This single step ran 254s - 42% of the unit-a
# lane, and unit-a was the slowest of the three, so it was 42% of the
# critical path. It rebuilds a max-size dense-CJK body and BPE-tokenizes
# it once PER MODEL, when the text is identical across models in a tier.
#
# The obvious speedup is memoizing the tokenizer, but this test imports
# worstCaseUpstreamCost / clampToMargin FROM PRODUCTION precisely so the
# guard and the runtime can never disagree about what a call costs. That
# property is worth more than four minutes, so the step is untouched and
# moved off the critical path instead, where its duration stops mattering.
# Pricing margin invariant (worst-case upstream < price on every gateway tier, failover links included; cap-before-spend; 410 tool_gone telemetry - offline)
t node scripts/test-pricing-margin.js
# Pro tier margin clamp when a model's output price equals the tier's price bound: priced at the bound, clamped to the last token (offline, own fixture)
t node scripts/test-pro-clamp-at-cap.js
# A model whose reasoning bills outside max_tokens is quoted and clamped for it: the metered quote covers the measured token mixes at the markup (private table, offline)
t node scripts/test-metered-uncapped-reasoning.js
