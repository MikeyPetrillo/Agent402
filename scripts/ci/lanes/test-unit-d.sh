# Test list for the test-unit-d lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-d N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (328 scripts, one process each)
# The example sweeps wait a browser-pool call out to the pool's own bound (offline)
t node scripts/test-browser-call-budget.js
# Buyer contact points by product: counts only, an unread store never reads empty, operator route on the app (offline)
t node scripts/test-buyer-contacts.js
# Spending wallets' yearly totals per recipient: stub chain reads, bounded resumable steps, operator routes (offline)
t node scripts/test-payee-totals.js
# Scripts read src/server.js and src/x402-index.js through serverSource()/indexSource(), so a moved module is inlined back at its marker (offline)
t node scripts/test-server-source-readers.js
# Client route discovery and output validation (clean-room behavior test, offline)
t node scripts/test-cleanroom-client-contract.js
# Paid scan budget (a public route must not spend without limit)
t node scripts/test-paid-scan-budget.js
# A registry listing is not a seller answering (origin-responded)
t node scripts/test-origin-responded.js
# Monitor scheduler (welcome/scheduled/change/TLS/filing delivery, paid-run bounds, backoff, lock)
t node scripts/test-monitor-scheduler.js
# Tempo transfer feed (incremental sync, overlap dedupe, coverage gating, leaderboard source A vs RPC fallback - offline)
t node scripts/test-tempo-transfers.js
# Route-and-execute (SOR executing surface — resolution, caps, receipts — offline)
t node scripts/test-route-execute.js
# Capability gaps (one list for find, the router and route-execute: an IP geolocation task is a miss unless a row is named for it; every other task ranks and runs as before - offline)
t node scripts/test-capability-gaps.js
# Router terms: "add" is not read inside "address"; every other term keeps the substring rule (offline)
t node scripts/test-route-term-false-friends.js
# Phrase aliases and arithmetic in words: a phrase scores its tool only when the query writes it whole; "5 plus 7" is the calculator's (offline)
t node scripts/test-phrase-aliases.js
# Status page store (unobserved days are never uptime; stale is never operational — offline)
t node scripts/test-status-store.js
# Status page reads at scale (two million rows: the page is byte-identical to the whole-table reads, every history-independent read is an index search, the kept count equals
t node scripts/test-status-store-scale.js
# /llms.txt route-execute tier pricing derived from EXEC_TIERS (a future 5th tier can't go silently missing — offline)
t node scripts/test-llms-route-execute-tiers.js
# Status probe worker (Cloudflare cron observer mapping; stubbed fetch — offline)
t node scripts/test-status-probe-worker.js
# Tool and upstream failure monitor (counting by class and origin, the word thresholds, the replica merge, the Celo settle demotion and its safety rule, words-only public view,
t node scripts/test-tool-failure-monitor.js
# One outside seller's failures across many buyers: the operator-only sellerFaults word, with hysteresis
t node scripts/test-seller-fault-spread.js
# Our own relayers' balances and runway on the operator view of facilitatorFunds; the public answer unchanged
t node scripts/test-own-relayer-operator-status.js
# Solana fee payer gas runway (ok, low, empty, unread, standby at share 0, words only publicly, one log per state change) and the EVM fallback log rule - offline
t node scripts/test-facilitator-gas-svm.js
# heartbeat.yml's failure-word step run against stubbed curl and gh (pages, comments, closes; slugs only, never counts or upstream names) and the Worker's matching alarms - offline
t node scripts/test-heartbeat-failure-words.js
# Three gateway-status words and their two observers
t node scripts/test-status-word-pagers.js
# heartbeat.yml issue lookups keep only the exact alarm title (a title search also finds near-identical titles; the wallet steps never touch each other's issues) - offline
t node scripts/test-heartbeat-issue-lookup.js
# Paid 200 answer classes (ok / empty / error-shaped / unchecked), the toolAnswers word and its heartbeat + Worker alarm, the identical-answer read over a scratch sales ledger, the
t node scripts/test-answer-shape.js
t node scripts/test-charged-failure-leg.js
# Scheduled checks GitHub did not start are started within their window, and one that stays missing pages (offline)
t node scripts/test-scheduled-checks.js
# 402 Index price sync (reprices only our own priced listings that drifted; other hosts, unpriced and unsold rows untouched - offline)
t node scripts/test-index402-sync.js
# Refresh of our x402scan and MPPScan entries after a deploy: when it writes, what it refuses to sign, one write a site (offline)
t node scripts/test-scan-listings-refresh.js
# Render deadline cancellation (R-09 — timed-out contexts close before the slot frees; live contexts never exceed the limit — offline)
t node scripts/test-render-cancel.js
# Stripe MPP settlement (stripe/charge cards via SPT — mint/binding/settlement-ordering, $0.50 min — offline)
t node scripts/test-mpp-stripe.js
# Composite cap enforcement (maxUpstreamUsd is checked at the shared chokepoint, not merely declared - offline)
t node scripts/test-composite-cap-enforcement.js
t node scripts/test-composite-context.js
# Agentic Finance glossary (one DefinedTermSet, anchors unique, category term aliased, explainer bodies link it, post + sitemap + llms - offline)
t node scripts/test-glossary.js
# x402 Leaderboard pure helpers (offline; Bazaar parsing + ranking)
t node scripts/test-x402-leaderboard.js
# x402-kit tests (transfer-auth typed data + live Base RPC reads)
t node scripts/test-x402-kit.js
# Stock token pool price (sqrtPriceX96 both orders, label and flags, thin pools, 400/5xx, curated list against recorded chain answers - offline)
t node scripts/test-stock-token-price.js
# Wallet positions and PnL (model chain: multicall batches, pool prices, Aave and LP reads, average-cost ledger, log walk splits and budget, lanes never PublicNode - offline)
t node scripts/test-wallet-portfolio.js
t node scripts/test-company-registry.js
t node scripts/test-companies-house.js
t node scripts/test-named-entities.js
# Stock token swap bars (Swap log decode both orders, UTC day and hour edges, resume after restart with no double count or gap, bounded reads per tick and day, the lease, history partial fields, 24-hour fields null with the reason - offline)
t node scripts/test-stock-token-history.js
# Algorand marketplace page tests (offline, fixture snapshot)
t node scripts/test-algorand-page.js
# Homepage tests (offline, fixture snapshot)
t node scripts/test-home-page.js
# Paid-call figure on home, /101 and tool pages: steps, receipt switch, no cost or revenue figure, still under reduced motion (offline)
t node scripts/test-paid-call-figure.js
# Charts on /scorecard, /proof and /leaderboard: drawn only from published data, no dollar figure on the scorecard or proof charts, top ten without our own wallet (offline)
t node scripts/test-svg-charts.js
# Header: Pricing, Company, Status as plain links, one primary action, every earlier destination still linked (offline)
t node scripts/test-nav-primary.js
# No pulsing status dot, frosted menu bar, hero glow canvas or accent-stripe note box (offline)
t node scripts/test-no-generic-tells.js
t node scripts/test-badge-contrast.js
t node scripts/test-ga-snippet.js
# GA key events: buy clicks and checkout starts reach GA with the product only (stub DOM, offline)
t node scripts/test-ga-key-events.js
# Prefilled storefront link (/reports?product=&input=): the page's own script selects the card and fills the field in a DOM, never submits, unknown product is the plain page, the server never writes the value into the HTML
t node scripts/test-reports-prefill.js
# The guide site: named in the menu, /learn, /how-to-pay and llms.txt as plain links; this site's explainer pages link its explainers, keep their own canonical and stay indexable
t node scripts/test-guide-site-links.js
# Page analytics in a DOM: one consent decision, nothing loads in Europe before Allow (time zone or the CDN country), PostHog in memory, equal buttons, GPC loads nothing, the footer reopens the choice
t node scripts/test-analytics-privacy.js
# The page-speed beacon: its token switch, the loader only outside the asked-first region, never on a bearer page, /privacy reads the switch
t node scripts/test-cdn-rum.js
# Age, self-hosted fonts, analytics off-switches, recurring-mail stop links, renewal terms after purchase, the copyright agent
t node scripts/test-compliance-surfaces.js
t node scripts/test-chain-page-cache.js
# ?seller= views: unknown sellers never build, one build per listed seller, bounded memo, flat heap
t node scripts/test-chain-seller-view-memo.js
# Operator heap read names every large store: sizes track the heap, the read stays bounded at production scale, operator-only (free-mode boot, offline)
t node scripts/test-memory-stores.js
# Operator memory read by counts: process and V8 figures, store entry counts, pool workers, child processes; no heap walk, sampler or snapshot; bounded CPU at production scale (free-mode boot, offline)
t node scripts/test-process-memory.js
# Operator demand-board page tests (verdict rendering, no double-escape, robots disallow — offline)
t node scripts/test-operator-wishes.js
# Rail self-heal (the facilitator map cannot silently drift)
t node scripts/test-rail-selfheal.js
# Egress meter (cheap, safe, host-only, never throws on the hot path)
t node scripts/test-egress-meter.js
# Raw fetch audit: every fetch outside the guard is on a classed allowlist
t node scripts/test-raw-fetch-audit.js
# Stellar activity scan tests (offline, fixture Horizon records)
t node scripts/test-stellar-activity.js
# Kit2 tool tests (36 tools, exact-output assertions)
t node scripts/test-kit2.js
# Stripe subscriptions (checkout, provisioning, webhook signature discipline)
t node scripts/test-stripe-subscriptions.js
# Monitor renewal terms beside Subscribe and on Checkout; the manage-link route (same answer, rate limits, one send)
t node scripts/test-monitor-manage-link.js
# Prepaid card credits (mint-once, exact micro-dollar balances, gate debits only on 200, 402 on insufficient, operator view)
t node scripts/test-credits.js
t node scripts/test-credits-terms.js
# Personal-use credits (off by default): offered in the US only, billed elsewhere refunded, the use kept on the key, Gemini models through Google Cloud only.
t node scripts/test-credits-personal.js
t node scripts/test-credits-promo.js
# A credits refund of a USDC payment waits for the operator's approval; the method is withheld for New York; the terms say so.
t node scripts/test-credits-usdc-refunds.js
# A refund retry racing its own refund.failed never records the older refund over a newer one; a success settles once.
t node scripts/test-credits-refund-race.js
# Two credits balances combined into one: the money once after a stop at any write, each payment refunded its own part, the old key, connected apps, the route and the page form
t node scripts/test-credits-combine.js
t node scripts/test-credits-approvals.js
t node scripts/test-refund-event-orders.js
# A credits top-up paid from a wallet (off by default): whole cents, one purchase per Idempotency-Key, a challenge that pays only its own purchase, every refusal before money moves, credit only after the chain's proof, one outcome per transfer; the HTTP shape (offline)
t node scripts/test-credits-purchase.js
# The key's side of it: which keys the route serves, the reservation, the daily limit with the paying wallet counted across keys, credit once, wallet-bought credit final on a refund request, the three-state screen and the re-screen, the switch and its copy, the books (offline)
t node scripts/test-credits-purchase-key.js
# What the chain says decides it: an unread chain never fails a purchase, a transaction is failed only once it can no longer land, one sent after "not sent" is watched and owed, a transfer already sent is owed at the chain's amount to the chain's sender once, a lost record gives its room back; the totals by billing place; the limiter passes only a purchase's own paid retry (offline)
t node scripts/test-credits-purchase-chain.js
# Where money goes back and where it must not: a card refund never takes wallet-bought credit, the wind-down books each wallet payment's unspent share as owed by hand, New York by code, name and ZIP, the terms floor, a revoke that waits, no purchase counts on the wallet door, one re-screen record per key and wallet, the refund job's class (offline)
t node scripts/test-credits-purchase-refunds.js
# The real wiring against the real refund ledger with only the Tempo calls stubbed: a readable Payment-Receipt, an unread chain answered 202, a sent transfer owed once, the wind-down's owed rows closed when paid, the operator view, the re-screen on a list refresh, the retention pass (offline)
t node scripts/test-credits-purchase-wiring.js
# What each public surface says of it, switched off and selling: the /terms sentences it changes, the refund terms, the conformance cell, the OpenAPI document, the agent documents, the top-up fields, the /status row, the status word; two boots of the real server, off and on with nothing it needs (spends nothing)
t node scripts/test-credits-purchase-surfaces.js
# The paid canary's credits top-up leg: skipped when switched off, with no key or no room; pages before signing on a challenge that asks wrongly; one signed transaction, one Idempotency-Key; its /status row shows only while the route sells (offline)
t node scripts/test-canary-credits-topup-leg.js
# Claim-once on the file store: racing claims (two buyers, a refusal, a top-up, two processes sharing the directory) keep every index entry; one session mints one key.
t node scripts/test-credits-claim-race.js
# Purchase checks: card authentication and neutral tags on every checkout, checkout and purchase counts, failed payments, a flagged charge, the freeze and refund on a fraud warning, spending limits, revoke by key, the key format (offline)
t node scripts/test-credits-purchase-checks.js
# The private credits table: no defaults in code; without it nothing is sold and the word reads attention.
t node scripts/test-credits-guards.js
# Credits for people: top-ups within the cap, refunds across payments, email sign-in, history and CSV, a new key, receipts and the low-balance email; absent with sales off.
t node scripts/test-credits-account.js
# The card buyer's path: its pages, the card named beside every wallet line, and first in each quick start (offline)
t node scripts/test-card-path-pages.js
t node scripts/test-card-route-named.js
t node scripts/test-card-route-order.js
# The balance page code sign-in: single use, tries, lockout, expiry, one answer for every address; the chosen pack leads to its checkout; the thanks page shows a webhook-minted key once to the browser that paid (offline)
t node scripts/test-credits-code-sign-in.js
# A key holder's spend view (/credits/spend, GET /api/credits/spend): only the key presented, 401 with no data without one, private and no-store varying on Authorization, values equal to the ledger's (balance, today, limits, reset, activity, connected apps), no credits offer while sales are off (offline, one FREE_MODE boot)
t node scripts/test-credits-spend.js
t node scripts/test-credits-jobs-caps.js
# The credits figures (sign-in link life, session life, low-balance threshold) are read by every sentence that states them: changing one changes the copy (offline)
t node scripts/test-credits-figures.js
# The wind-down (the /terms "If the service stops" path): a dry run moves nothing, a pass refunds a balance across its packs newest first and never twice, a refused card is listed for another method, disputed and in-flight balances are skipped, monitor periods refunded or booked once, the switch closes every credit and monitor offer (offline, Stripe stub)
t node scripts/test-credits-winddown.js
# An unfinished holder refund on a disputed charge: an open dispute is skipped by the wind-down and the holder, a lost share is never refunded again (resend clamped), an undisputed one is resent.
t node scripts/test-credits-winddown-dispute.js
# The wind-down switch never stores in the shared temp directory: with no store it is env-only, a fresh boot is not winding down (offline, one FREE_MODE boot)
t node scripts/test-wind-down-store.js
# "Credits never expire" carries the unclaimed-property sentence on every surface; the FAQ lists every refund status; the unclaimed-refunds changelog entry and comments carry no legal framing or statute (offline)
t node scripts/test-credits-inactive-copy.js
# The unclaimedReport and childSafetyReport words are operator-only on /api/gateway-status (operator and probe tokens, private); the Worker and the heartbeat read it with a token; the wind-down operator routes (one FREE_MODE boot)
t node scripts/test-gateway-status-operator-words.js
# CAN-SPAM: every outbound email carries the physical postal address
t node scripts/test-email-postal-address.js
# List-Unsubscribe headers reach both email providers (ZeptoMail mime_headers, Resend headers)
t node scripts/test-email-unsub-headers.js
# Prepaid credits are not SOLD by default (no held balance), but existing keys still redeem
t node scripts/test-credits-sales-gate.js
# While credits are on sale the home hero, /pricing, /docs, the 402 body and server.describe point at /credits; off, none do
t node scripts/test-credits-discovery.js
# What each credits pack covers, the /credits picker (with and without script), a balance as calls left, from listed tools only
t node scripts/test-credits-coverage.js
# Every 429 carries Retry-After: a static scan of src/ plus limiters past their bound on a booted FREE_MODE server
t node scripts/test-retry-after-429.js
# Every Stripe client sends the pinned API version, never the SDK default
t node scripts/test-stripe-api-version.js
# The Stripe webhook reads both releases' event shapes, verifies either endpoint's secret, and applies an event once
t node scripts/test-stripe-webhook-versions.js
# Fetch-guard error attribution (upstream 4xx→422, 5xx→502; media Content-Type fail-fast)
t node scripts/test-fetch-guard.js
# A refused egress destination (cloud metadata in every spelling the guard reads, private ranges, internal host names, loopback admin ports) on the fetch, render, connect and proxy paths writes one bounded log line naming its class, never the URL, host or query (port-0 boots and in-process - offline)
t node scripts/test-blocked-route-logged.js
t node scripts/test-ssrf-literal-ip.js
t node scripts/test-ssrf-redirect-hops.js
# Guard lookups run on c-ares, not the thread pool: a full pool and unanswered names never delay a healthy one
t node scripts/test-dns-pool-starvation.js
t node scripts/test-dns-name-filter.js
t node scripts/test-dns-resolver-failure.js
# A string input the handler caps by length declares maxLength in its published schema (offline, measured)
t node scripts/test-input-schema-caps.js
# Contact surfaces name the role addresses; the personal mailbox only where another record fixes it
t node scripts/test-role-addresses.js
# email-validate names the mailbox provider from the MX lookup it already makes (offline)
t node scripts/test-mailbox-provider.js
t node scripts/test-undici-dispatcher.js
# Discovery & trust surfaces (/.well-known/x402, /api/reliability)
t node scripts/test-discovery.js
# Bazaar validate client (catalog method travels, required vs advisory, 429 backoff, unreadable never valid - offline)
t node scripts/test-bazaar-validate.js
# Anthropic Messages wire on the five tiers (validation, probe clamp, outbound prefs, billing strip, failover, paid-empty guard, SSE scrub - offline)
t node scripts/test-llm-messages.js
# Reasoning fitted to the output cap: a buyer effort or budget too high for a small cap is lowered before the call and disclosed, one same-model retry at the lowest effort after an
t node scripts/test-llm-answer-fit.js
# Wire parity: one caller mistake or upstream condition gets the same class of answer on chat completions, Messages, Responses and generateContent, and a metered request that cannot
t node scripts/test-llm-wire-parity.js
# Upstream error pages: no /v1 or gateway error answer carries an upstream's HTML or text page; only a JSON body's own message is relayed, every status class and the settle-first fields kept (offline stub)
t node scripts/test-upstream-error-pages.js
# Error disclosure sweep: every unauthenticated surface class on free and paid boots (unknown route, every catalog route with malformed, oversized and mistyped bodies, malformed payment and credits headers, a handler that throws, an upstream answering a stack trace or an HTML error page) answers no stack frame, path, dependency version, internal host, SQL or setting name, and no X-Powered-By (port-0 boots - offline)
t node scripts/test-error-disclosure-sweep.js
# The gateway suites pass on the placeholder cost table too (docs/example-upstream-costs.json; prints exit codes and counts only - offline)
t node scripts/test-example-costs-suites.js
# Availability failover: a model with no live host is served by its same-family successor (named in the reply), model_fallback:false opts out, rate limits retry the same model first
t node scripts/test-gateway-availability.js
# Flight search and status: sellers are config, payTo pinned and capped, no second seller after a payment may have left, spend guard first (offline)
t node scripts/test-flights-kit.js
# Google's native generateContent wire (translation, not a relay)
t node scripts/test-llm-gemini-kit.js
# The CLASS of a 4xx in telemetry, and the promise no buyer text rides with it
t node scripts/test-refusal-reason.js
# A spend ceiling that pauses routing names its rule, reason and fix on every route that spends (offline)
t node scripts/test-spend-refusal-rules.js
# Returning-buyer baseline: paid days per outside wallet, day-1 to day-2 return, operator-only route (offline)
t node scripts/test-returning-buyers.js
# OpenAI's transcription wire: the hand-written multipart parser
t node scripts/test-multipart.js
# Cross-origin reads for the machine surfaces (browser-side x402 buyers)
t node scripts/test-cors.js
# Solana revenue scanner (token-balance decode + classification)
t node scripts/test-revenue-scan-solana.js
# USDC settle-receipt network attribution (viaUSDCByNetwork)
t node scripts/test-stats-network.js
# Internal settled calls (canary / Tempo volume) never book as external paid demand
t node scripts/test-stats-internal-paid.js
# WALLET_BLOCKLIST payer matcher (blocked wallets refused pre-settle)
t node scripts/test-wallet-blocklist.js
# Builder Code suffix parser (ERC-8021 round-trip vs @x402/extensions encoder)
t node scripts/test-builder-attribution.js
# Usage report (payment-keyed identity, payer-scoped ledger view, spoof lock — offline)
t node scripts/test-usage.js
# STT margin cap (duration enforced locally before any OpenAI spend — offline)
t node scripts/test-stt-cap.js
# The transcription probe: a crafted container never reaches the header parser; the parse runs off the event loop (offline)
t node scripts/test-audio-probe-bound.js
# TTS lite tier (Kokoro over OpenRouter): contract parity, the margin bound, refusals (offline)
t node scripts/test-tts-lite.js
t node scripts/test-tts-elevenlabs.js
# AI-generated voice disclosure: every speech tool says so before payment and in every answer (field or header) (offline)
t node scripts/test-ai-voice.js
# AI-generated mark: every model-backed answer carries X-AI-Generated (and aiGenerated on JSON), bytes untouched; the whole catalog on a booted server
t node scripts/test-ai-generated.js
t node scripts/test-answer-charges.js
t node scripts/test-answer-charges-paid.js
# The Data Processing Addendum: offered on request, entity, roles, SCC modules and UK Addendum by reference, the /trust sub-processors, other recipients, breach notice, links, sitemap and date
t node scripts/test-dpa-page.js
# EU and UK representatives on /privacy and /dpa: printed only while set, escaped, never a placeholder; the operator word and the date
t node scripts/test-privacy-representatives.js
# TTS per-request quote: anchors, round-up, floor, the served body, refusals before any spend (offline); the margin at every length against the private rows
t node scripts/test-tts-quote.js
t node scripts/test-tts-margins.js
# Dub (translate, then speak): both steps stubbed, uncharged step failures, the cap before any call, language forms, json mode, the price sum (offline)
t node scripts/test-dub-kit.js
# Redact-chat (mask, then the real v1-chat handler on a stubbed upstream): no original leaves, local restore, 400s before any call, the price sum (offline)
t node scripts/test-redact-chat-kit.js
# Summarize (a page or a text, then the real v1-chat handler on a stubbed upstream): 400s before any settle, private URLs refused, settle before the model call, the price read from pdf-summarize (offline)
t node scripts/test-summarize-kit.js
# Image understanding and the room-types rows (the real v1-chat handler on a stubbed upstream): one call a picture, nobody identified, refused pictures named before any settle, a failed one not charged on upto or credits, rows in the page's own words (offline)
t node scripts/test-image-describe.js
t node scripts/test-fetched-picture-budget.js
# Room-types rows as typed fields (hand-written page fixtures, every pack step stubbed): numbers for sleeps and bedrooms, yes, no or not listed per feature with its evidence, shared photos flagged, fees and rate options as posted (offline)
t node scripts/test-room-rows.js
# Room-types regression set (made-up copies of a buyer's pages, the photo replies recorded per picture and look, no model call): premium dishwasher yes through the closer look, oceanfront no, the pinned model matches the recordings, the main photo kept, a policies page zero rows with parking in the resort fee, blocked pages answer errorCode blocked (offline)
t node scripts/test-room-regression.js
# room-types-batch, the pack over several room pages of one site (every pack step stubbed, a paid port-0 boot on a stub facilitator): one site per call, quoted per page and charged per page read on upto and credits, exact refused before any gate with an upto-only 402, no owed row, stop on a block, shared photos named, the pack itself a fixed price that refuses urls, a job, two unsettled runs refuse the wallet (offline)
t node scripts/test-room-types-multi.js
# /.well-known/x402list.txt: unset or not one line answers 404, set serves exactly the token, no-store, exempt from the sanctioned-regions gate like security.txt (offline)
t node scripts/test-x402list-token.js
# Second opinion (several models, one combined answer, on a stubbed upstream): a failed or unserved model left out, fewer than two replies a 502, replies as quoted text (offline)
t node scripts/test-second-opinion.js
# Stellar late-settle confirmation (a confirmed transfer overrides the facilitator; a payment to anyone else never does — offline)
t node scripts/test-stellar-confirm.js
# Stellar one payment, one answer: the signed entry claimed before settle, a re-encoded copy refused, the success-path tx claim, the replay key (offline)
t node scripts/test-stellar-nonce-claim.js
# Stellar readers on XDR the previous SDK wrote: payer, screen list, signed payment, nonces, expiry and confirm answer as 16.4.1 did; the V2 credential arm read (offline)
t node scripts/test-stellar-xdr-fixtures.js
# SVM settle-reason clarity (a measured empty wallet becomes "insufficient_funds"; specific reasons and funded wallets never rewritten — offline)
t node scripts/test-svm-clarify.js
# Refund ledger + planner (idempotent debts, evidence-gated resolution, caps, canary excluded, no silent chain drops — offline)
t node scripts/test-refund-ledger.js
# Refunds repay the settled amount from the sale record (premium above list, discount below, booked price when none; caps and the inbound proof read it - offline)
t node scripts/test-refund-settled-amount.js
# Owed refunds within 7 days: refundsOwed reads overdue past 5 days (ledger and card refunds; 4- and 6-day controls; Worker and heartbeat page on it - offline)
t node scripts/test-refunds-overdue.js
# A Lightning refund waiting on its buyer's claim is owed, never overdue (SQLite ledger, in-memory claim store)
t node scripts/test-refunds-overdue-lightning.js
# A partial answer owes back its unread share by the large crawl's rule (funding screener, onchain-sql; <tx>#unread, offline, real ledger)
t node scripts/test-unread-share.js
# Unclaimed refunds (the dormancy report lists only rows past three years, no payer; remit needs a reference and a note, leaves the owed count, never reopens; refund-run never plans one - offline)
t node scripts/test-refund-dormancy.js
# Money records past retention (sales and resolved refunds 7 years, sanctions 10; dry run unless LEDGER_RETENTION=apply; owed and blocked refunds never removed - offline)
t node scripts/test-ledger-retention.js
t node scripts/test-purchase-record-retention.js
# Every local money journal file is private: created 0600, an existing one made 0600, a link or FIFO at the path refused (target untouched), the compaction temp 0600; rows unchanged (offline)
t node scripts/test-journal-file-mode.js
# Every local state file is private: src/ writes a ledger, store, journal or book only through src/private-file.js (a raw fs write outside it and its exact list fails); the helper creates 0600, refuses a link, FIFO or another user's file, rewrites through a private temp; the outbound, MPP and sanctions stores through their modules (offline)
t node scripts/test-private-file-writes.js
t node scripts/test-private-lock-fairness.js
# Outbound new-destination watch (first sighting per chain+recipient, ok/new/burst words, window expiry, file-mode persistence across a restart, word-only public field - offline +
t node scripts/test-outbound-destinations.js
# Refund lookup (exact tx only, unknown == no refund, no payer leak, own rows on my-usage, rate limited - boots its own server)
t node scripts/test-refund-lookup.js
t node scripts/test-refund-status-word.js
# Refund ledger routes: a full refund run's call burst is never refused; the runner resends only a 429 (boots its own server)
t node scripts/test-refund-ledger-limiter.js
# Operator refund update: 409 only for a state conflict, 503 when the store refuses the write, 400 for missing evidence (boots its own server)
t node scripts/test-refund-update-route.js
# Daily MPP reconciliation (every mismatch category, unknown never ok, idempotent reruns, words-only public status, operator-only routes — offline)
t node scripts/test-mpp-reconcile.js
# Refund pre-send proof (same payer, our payTo, enough value, on a transaction that actually succeeded — offline)
t node scripts/test-payment-verify.js
# Refund job proves a route-execute debt paid to a spending wallet (the real job, refund.yml's env, stub chains — offline)
t node scripts/test-refund-run-self-funding.js
# Refund job on Tempo and Solana: dry run plans only, claim before send, one send per debt, outbound proof before paid, void never sent (stubs only, offline)
t node scripts/test-refund-run-chains.js
# Refund job receipt hosts: REFUND_RPC_<id> first, an empty receipt read again, then the next host; no URL in any reason or log line; the real job proving a Celo receipt (stubs only, offline)
t node scripts/test-refund-receipt-hosts.js
# Refund job on the retired rails (OP Mainnet, Avalanche, Sei): the treasury and pinned USDC stand in for the live 402, proof and transfer per chain, unknown network still refused (stub RPC, offline)
t node scripts/test-refund-retired-rails.js
t node scripts/test-asn-resolver-fallback.js
# Payment-header precedence (attribution must follow the header the middleware SETTLES from — offline)
t node scripts/test-payer-header-order.js
# Refund monitor (stuck sends page, in-flight ones do not, and no address ever reaches a public issue — offline)
t node scripts/test-refund-monitor.js
# Model-drift redaction (no dollar figure, bare decimal or exponent reaches the log or issue; stale-high grader on stub rows; offline)
t node scripts/test-model-drift-redaction.js
# Model-drift hold (a stale-high-only run pages only after another; every other failure pages at once; offline)
t node scripts/test-model-drift-hold.js
# Bazaar register verdict (harvester lag is not a failure; a failed or unpaid route is — offline)
t node scripts/test-bazaar-verdict.js
# Bazaar feed read (two full passes must agree, a third on disagreement; only routes absent from every pass are bought; short pages never end a walk, offline)
t node scripts/test-bazaar-twopass.js
# External-buy spend cap (reserve before send; release only on a conclusive on-chain miss — offline)
t node scripts/test-spend-budget.js
# Third-party catalog (disclaimers present, seller strings inert, links nofollowed — offline)
t node scripts/test-index-tools-catalog.js
# Burner-key log guard (agent-e2e never prints a private key on funding timeout; no console.* emits a raw key — offline)
t node scripts/test-burner-log-guard.js
# Algorand rail canary classifiers (upstream/edge outage vs real defect — offline)
t node scripts/test-algorand-canary-classify.js
t node scripts/test-algorand-canary-run.js
# Catalog floor invariant (floorViolation — null at ≥400, kit-missing message)
t node scripts/test-sync-count-floor.js
# Class guard, typed counts: a number compared against a catalog collection in a test, or typed before what the catalog counts in public markdown (README, wiki, docs, package READMEs), is derived or imported from sync-count; the baseline of what is left only shrinks (offline)
t node scripts/test-typed-counts.js
# Class guard, tests that miss a mutation: each mutation a review found (survived or caught) is applied in an export copy and its suite must fail there; each suite first passes unmutated (about 40 s, offline)
t node scripts/mutation-smoke.js
# mutation-smoke's verdict: a catch is a numeric non-zero exit with a failing check; a timeout, a kill or a crash with none is not (offline)
t node scripts/test-mutation-smoke-verdict.js
# Self-check semantic invariants are meaningful (good passes, broken fails)
t node scripts/test-invariants.js
# CDP kit unit tests (JWT signing both key formats, validation, faucet gate — offline)
t node scripts/test-cdp-kit.js
# onchain-sql-lean: one query sent at most, the lean row cap, the same input refusals as onchain-sql (offline, stubbed service)
t node scripts/test-onchain-sql-lean.js
# onchain-sql-v2 and onchain-sql-lean-v2: integer columns as JSON numbers by the service's column types, a value past 2^53 - 1 kept as text, the v1 answers unchanged (offline, stubbed service)
t node scripts/test-onchain-sql-v2.js
# onchain-sql day windows for a long-range select, against a stub query service (offline)
t node scripts/test-onchain-sql-windows.js
# onchain SQL reads sign with their own CDP key pair, the main pair when it is unset (offline)
t node scripts/test-cdp-sql-key.js
# onchain-sql busy answer spread, in-flight place wait (first come first served), pairs back to back, monotonic pacer clock (offline)
t node scripts/test-onchain-sql-pacer.js
# onchain-sql query-count histogram: queries per call by how the response ended, stored as counts only, 35 days kept (offline)
t node scripts/test-sql-query-stats.js
# CDP facilitator config built on the kit's JWT minter (header groups, claims, wire path; offline)
t node scripts/test-cdp-facilitator.js
# Seller-trust honesty invariants (no evidence never reads as a bad verdict; advertised ≠ settled — offline)
t node scripts/test-seller-trust.js
# Seller-dossier honesty invariants (unknown is unknown; inherited wallets named; no score; flags name their evidence — offline)
t node scripts/test-seller-dossier.js
# F-15: what the dossier and the leaderboards publish about NAMED outside businesses
TARGET_URL=http://127.0.0.1:3000 t node scripts/test-third-party-reports.js
# Seller payability check (buys one call from a seller): contract, the spend bound, the wrong-domain case, every refusal (offline stubs)
t node scripts/test-seller-payability.js
# Package integrity (files allowlist covers every import; no sibling dep range excludes what we ship — offline)
t node scripts/test-package-integrity.js
# A breaking client change reaches only a buyer who chose it: the adapters that install the client ask for 1.0.0 or later, and the ranges they published before it refuse 1.0.0; each earlier name's forwarding range is the registry's and refuses the first release with the new code, and both Python packages ship as 1.0.0 or later (offline)
t node scripts/test-client-major-floor.js
# Published packages retry a shed discovery 503 (bounded, capped, never a paid call) and then name the surface (offline stubs)
t node scripts/test-package-shed-retry.js
# Every SOLD skill pack has a real step config (a pack without one answers 200 with 0/N steps and still charges — offline)
t node scripts/test-skill-pack-steps.js
# A pack that promises something per item does it for every item its call lists: every trip stop forecast and every leg measured, both loan offers worked out, one address a call said plainly (offline)
t node scripts/test-pack-per-item.js
# A skill pack is never less guarded than a step it runs (long-running, composite guard, windows, accepts; offline)
t node scripts/test-pack-step-guards.js
t node scripts/test-inner-tools.js
# Every skill-pack step sends only input keys its tool declares (boots its own FREE_MODE server on port 0)
t node scripts/test-skill-step-inputs.js
# The charge sentence prints on a route call and never inside a step (marks offline, then its own FREE_MODE server on port 0)
t node scripts/test-not-charged-scope.js
t node scripts/test-unpaid-refusal-charged.js
# A pack's copy matches its run mode (chain vs fanout); wallet-audit reads a token the wallet holds (offline)
t node scripts/test-pack-copy-modes.js
# The content-pipeline guide and wiki derive the EVM-only, no-Tempo stages from isLongRunningSlug (offline)
t node scripts/test-content-pipeline-guide.js
# Every model-backed tool says so in its description, and World Bank and FRED credits survive the listing cap (boots its own FREE_MODE server on port 0)
t node scripts/test-catalog-honesty-markers.js
# Each auto-paying package's default per-call ceiling covers the dearest fixed price in /api/pricing (boots its own FREE_MODE server on port 0)
t node scripts/test-package-cap-defaults.js
# Refund backfill decides who is OWED money: who is in, who is out, idempotent (offline, temp ledgers)
t node scripts/test-refund-backfill.js
# Upstream-spend meter records with PostHog OFF and in exact micro-dollars (offline)
t node scripts/test-upstream-spend.js
# Every model-backed kit outside the chat tiers
t node scripts/test-upstream-spend-meter.js
# Analytics redaction (per-tool table never reaches an unauthenticated caller - seeded, DB not required)
t node scripts/test-analytics-redaction.js
# Reveal-on-scroll no hero flash (the hero must never hide behind opacity:0 waiting on the observer)
t node scripts/test-reveal-no-hero-flash.js
# Revenue buyers series (distinct-count semantics; seeded ledger — offline)
t node scripts/test-revenue-buyers.js
# Circle Gateway batched sales on /revenue (off-chain label, no figure
# with none, a withdrawal mint never counted again; seeded, offline)
t node scripts/test-revenue-gateway.js
# Marketplace activity scan bounds (a paged walk must report the whole window,
# not its own page ceiling; stubbed sources — offline, spends nothing)
t node scripts/test-scan-cap.js
# Market terminal contract (palette resolves + clears WCAG AA in BOTH themes,
# no literal hex, escaping, and a capped scan still reads as a floor — offline)
t node scripts/test-terminal-tokens.js
# Revenue buyers trend (rolling 14d recent-vs-prior comparison — offline)
t node scripts/test-buyers-trend.js
# Per-chain price premiums (fee-charging rails priced in; dormant default byte-identical — offline)
t node scripts/test-price-premium.js
# Per-chain price floors (eip155:4663 never quotes below its floor; other chains unchanged; metered quotes floored; every surface reads one constant - offline)
t node scripts/test-network-floors.js
# Sales and debts book what was paid on the chain (floor, premium, signed EVM amount; other chains unchanged - offline)
t node scripts/test-paid-price.js
# Canary underfunded classification (empty burner is funding, never an outage — offline)
t node scripts/test-canary-underfunded.js
# Catalog buy (every tool bought at list price: grade, cap, rotation slice, funding preflight, exit codes - stub server + fake payer, offline)
t node scripts/test-catalog-buy.js
# Buy scripts honor the slow-route contract (respond-async up front, job followed, a failed job fails, one 400 respond_async_required fallback - stub server, throwaway signing key, offline)
t node scripts/test-slow-route-buy.js
# Catalog buy answers into examples: trimming, redaction, host/address guards, the never-overwrite merge rule, the enhancement report (synthetic captures, offline)
t node scripts/test-catalog-buy-examples.js
# Captured examples render where buyers read them: /openapi.json and the tool page carry the example, its date and model label (FREE_MODE boot on a free port)
t node scripts/test-captured-examples-render.js
# Payer identity (reads X-PAYMENT + legacy header; rejects unsigned/invalid — money-path regression lock — offline)
t node scripts/test-payer.js
# Payment rail scoping (A402-03 identity routes EVM-only; every other tool keeps all chains — offline)
t node scripts/test-payment-identity-rails.js
# Egress proxy validate+pin (F04 — proxy refuses CONNECT to loopback/RFC1918/metadata/ULA; Chromium can't rebind to a private dest — offline)
t node scripts/test-egress-proxy.js
# Safe-regex guard (rejects ReDoS patterns for caller-supplied regexes — DoS lock — offline)
t node scripts/test-safe-regex.js
# Regex tool budget covers the run, not the thread start: the published example answers under a slow worker start, a catastrophic pattern still ends as an uncharged 400, a worker that never starts answers 503 (offline)
t node scripts/test-regex-budget.js
# Sales ledger unit tests (named sales, internal/external classification, revenue math — offline)
t node scripts/test-sales-ledger.js
# Our own credits keys and card emails are booked internal (an unlisted one stays outside); the operator backfill previews, marks only matching rows on confirm and is a no-op the second time; the route refuses without the token (offline)
t node scripts/test-own-sales.js
# The /revenue card payments line counts card charges only (reports, invoices, packs) once each; credits calls stay paid calls and never payments; refunds and disputes leave the line, and the operator pack figures agree; the operator backfill is a dry run by default, idempotent, prints no ids and is refused under CI (stub processor); on-chain figures unchanged (offline)
t node scripts/test-card-payments-line.js
# x402 sales split into our own wallets and outside wallets per UTC day: provenance only, counts only, read-only on a seeded ledger, refused when the wallet lists cannot be read; the CLI refused under CI; operator-only route (offline)
t node scripts/test-sales-by-payer-origin.js
t node scripts/test-buyer-split.js
# One settlement, one sale: the writer does not write a second sale for a Solana signature, every counting reader reads a file with repeat rows as the file without them, the operator script's dry run changes nothing (offline)
t node scripts/test-sale-repeats.js
# Referral sales in the sales figures: once, outside, under the slug, at the gross (never the net, never named); the on-chain buyer behind the split contract; the operator reconciliation against a seeded book
t node scripts/test-referral-counting.js
# Weekly outside MPP agents: counts only, internal excluded, new vs returning over all history, operator-only route
t node scripts/test-mpp-agents-weekly.js
# Arrival path per sale (mcp, client package, http) on the operator surfaces; sweep/burst cohorts; the Gateway test buyer is ours
t node scripts/test-sale-path.js
# Named source of a card sale: utm_source from the page address through the checkout request, the session metadata and the sale hook to the ledger; unlisted values dropped; counted on /__operator/sales.json only (booted, Stripe answered by a local stub)
t node scripts/test-sale-source.js
# Paid-call funnel per day and arrival path (probes, 402s served, attempts, settlements, refusal classes, callers that never came back), the ledger half and weekly figures, a 400k-row cost bound, operator-only /__operator/funnel.json (paid boot, stub facilitator)
t node scripts/test-funnel.js
# Funnel sources: User-Agent family, Referer class, the discovery document a caller read last (keyed hash, window, cap), no-payment reasons, next-step and timeout counts on a real traffic store
t node scripts/test-funnel-sources.js
t node scripts/test-ai-referrers.js
# Paying wallets to operators on public evidence only: forward-checked ENS and Base names, a single-origin payTo, failed lookups never cached, deadline, concurrency, cache cap (stub clients)
t node scripts/test-payer-operators.js
# nextStep on a refused payment whose wallet cannot cover the call (state, who acts, command, wait) and emptyWallet on payment.info (FREE_MODE boot)
t node scripts/test-next-step.js
# Weekly operator scoreboard: ledger half (our rows out, 30-day shares, new payers with Arc out), operator-only /__operator/scoreboard.json, the local script's pure parts and private report directory
t node scripts/test-scoreboard.js
# Wallet labels: the private setting parsed strictly, no label without it, the weekly count and its report (offline)
t node scripts/test-wallet-labels.js
# The connector's internal x402 twins of six flagships: 404 without the loopback secret, resource /mcp with a valid MCP Bazaar extension, the route's accepts on every chain, settle on the final 200 only, no payment spent on both, sales booked x402-mcp (paid boot, stub facilitator)
t node scripts/test-mcp-x402-routes.js
# First-call allowance returning payers (operator view): granted wallets with a later outside paid sale, and within 7 days; one batched ledger read, cached (offline, temp SQLite ledger)
t node scripts/test-first-call-allowance-returned.js
# The seller boards rebuild at fixed slots, one at a time, never beside a crawl or under a high heap; a boot rebuilds only a missed slot (offline, simulated clock)
t node scripts/test-board-refresh-slots.js
# A board rebuild past its bound stops at its next checkpoint, keeps its cursors and its published board, and the next run resumes (offline, in-memory chains)
t node scripts/test-board-run-abort.js
# The Solana board: a boot rebuild over a backlog it cannot finish stops at its bound with its folds and cursor kept, the next resumes and clears the word, and a production-sized save holds no long turn (offline, in-memory chain, temp file)
t node scripts/test-solana-board-bound.js
t node scripts/test-solana-board-run-limit.js
t node scripts/test-attest-kit.js
# One mirror pull in flight; a fresh lookup during a running pull waits and pulls again (offline)
t node scripts/test-single-flight.js
# Repo-wide: no count-named field is the length of a LIMITed query result (source scan, offline)
t node scripts/test-capped-counts.js
# Every published figure carries its own scope: a capped, sampled, windowed or filtered
# number must say so in a machine-readable field, never only in prose (offline)
t node scripts/test-figure-scope.js
t node scripts/test-proof.js
# Tempo relay verdicts are visible (non-2xx relay status + body reach the rejection log, per-request — offline)
t node scripts/test-mpp-tempo-relay-errors.js
# A keyed broadcast the relay refuses for its validBefore is re-sent once without the key (offline)
t node scripts/test-mpp-tempo-idempotency-policy.js
# Tempo settlement mode: TEMPO_RELAY=off never calls the relay; unset keeps it (offline)
t node scripts/test-mpp-tempo-direct.js
# mppx's own Tempo charge replay claims sit in one store per process, redis-backed when configured
t node scripts/test-mppx-store.js
# Every Tempo server method constructs under a production runtime (mppx refuses one with no store there)
t node scripts/test-mppx-production-store.js
# Tempo direct mode screens every payment party against the OFAC SDN list before money moves (fixture list, offline)
t node scripts/test-sanctions-screen.js
# An x402 payer on the same EVM set is refused after verify and before the handler, nothing settles; no list serves (paid-mode boot vs stub facilitator - offline)
t node scripts/test-x402-payer-screen.js
# A refused payment writes one refusal record (the payer only when its payment verified), repeats count on one row, a flood holds the cap, retention prunes, the operator route refuses without the token and filters (file mode, then paid-mode boot vs stub facilitator - offline)
t node scripts/test-payment-refusals.js
# Sanctioned regions answer 451 before any payment work (a payment from one is never verified or settled; live control from an allowed country); the sanctions events store keeps each event and reads due until filed (paid-mode boot vs stub facilitator - offline)
t node scripts/test-sanctioned-regions.js
# Every rail that carries a payer address screens it (x402 EVM, Gateway, MPP evm, Solana, Stellar, Algorand, Tempo relay); a payer not listed is served; card and credits name no address (offline)
t node scripts/test-payer-screen-rails.js
# workflow_run references name a workflow that exists (GitHub matches on name:, a mismatch never fires - offline)
t node scripts/test-workflow-run-refs.js
# Every workflow job names a versioned runner image, never a moving -latest label (offline)
t node scripts/test-workflow-runner-pins.js
# Workflow trust gates (workflow_run jobs need a push run of this repo; PyPI build has no id-token; wish text fenced)
t node scripts/test-workflow-trust-gates.js
# Outside-PR check: DCO sign-off by the commit author and the CLA sentence; pinned, read-only, owner and bots exempt (scratch repo - offline)
t node scripts/test-dco-cla-workflow.js
# THIRD_PARTY_NOTICES.txt matches the lockfiles; no shipped package is copyleft-only (offline)
t node scripts/test-third-party-notices.js
# Metered settlement pricing rule (upto only, never above the ceiling, missing cost is not free - offline)
t node scripts/test-gateway-meter.js
t node scripts/test-metered-quote-binding.js
# The metered quote counts each piece at no fewer tokens than one per 8 characters; prose, code and CJK quote unchanged (offline)
t node scripts/test-quote-token-floor.js
t node scripts/test-model-catalog.js
# Metered settlement is wired and fails safe (sentinel never reaches a buyer - offline)
t node scripts/test-gateway-meter-wiring.js
# Payment scheme is read where @x402/core actually puts it (v1 top-level vs v2 accepted - pins the INSTALLED dep, offline)
t node scripts/test-payer-scheme-shape.js
# Supply-chain guards (npm publish token never shares a step with code execution; no consumer-install hooks; files-allowlist only; remote installs pinned + scriptless — offline)
t node scripts/test-supply-chain-guards.js
# Third-party behavioural scan of what we SHIP and what ships with it.
# The offline guard above proves our own repo is sane; this asks Socket
# whether any dependency has started behaving like malware since the last
# run - the question a static self-audit cannot answer. Blocks only on
# critical/high; a Socket outage or exhausted quota warns loudly and does
# NOT block (their uptime is not our release gate).
# Wallet E2E offline leg (keygen + leak audit; funded on-chain flow runs in paytest)
t node scripts/test-wallet-e2e.js
# MCP Registry find-latest-version helper (used by the publish job to auto-deprecate a superseded version — offline)
t node scripts/test-mcp-find-latest-version.js
# MCP Registry namespace proof check (the publish jobs' reader of /.well-known/mcp-registry-auth, against a stub: offline)
t node scripts/test-registry-proof-check.js
# The MCP Registry name is the domain's everywhere; the earlier name stays only on a listed line (offline)
t node scripts/test-registry-name.js
# The MCP Registry tools record in mcp/server.json changes only with a version bump (the markers job runs scripts/mcp-registry-bump.js over the push; offline)
t node scripts/test-mcp-registry-bump.js
# Stripe Link canary (run by hand from the operator's machine on the Link CLI's local session, scripts/link-canary-local.sh): reads every CLI answer shape, says why it stops, never hands a token to the CLI, and the wrapper's flags and refusals (offline)
t node scripts/test-stripe-link-canary.js
# FFmpeg video-decode lockout (R-06: every ffmpeg and ffprobe call passes an audio-only -codec_whitelist before -i, so the MagicYUV video decoder never opens; offline)
t node scripts/test-ffmpeg-novideo.js
# Join video clips: the published example joined by stream copy with no video decoder opened, soft captions and a voiceover, burn behind its switch, refusals before any paid work, settle before the speech upstream, one join at a time (offline, real ffmpeg)
t node scripts/test-video-join.js
# Log-injection guard (F24 — CR/LF + ANSI + control chars stripped from attacker-controlled log text — offline)
t node scripts/test-log-safe.js
# Postgres TLS policy by route (F11 — verified cert on public hosts, relaxed only on the private railway.internal mesh — offline)
t node scripts/test-db-ssl.js
# Local SQLite fallback contract: the stats and memory stores report persistence honestly and fail loud in prod without durable storage
t node scripts/test-stats-persistence.js
# Several processes opening one fresh SQLite store at once all boot (WAL switch retried on SQLITE_BUSY - offline)
t node scripts/test-stats-concurrent-open.js
# Buyer SDK response-size ceiling (refused before parsing; a paid oversize says it was paid - offline)
t node scripts/test-client-response-cap.js
# Long-running routes are EVM-exact-only by ONE definition (server and the AVM sweep agree - offline)
t node scripts/test-long-running-parity.js
# Buyer SDK spending caps (concurrency reservation + 402-amount inspection — wallet-safety lock — offline)
t node scripts/test-client-caps.js
# PDF toolkit tests (merge/split/rotate/info/images-to-pdf)
t node scripts/test-pdf.js
# PDF text extraction runs pdf.js in a worker; a spinning PDF never holds the loop (offline)
t node scripts/test-pdf-text-offthread.js
# Demand-kit tests (pdf-to-markdown)
t node scripts/test-demand.js
# Media-kit tests (ffprobe, mp4-to-mp3, loudnorm — real ffmpeg)
t node scripts/test-media.js
t node scripts/test-answer-cap.js
# Finance-math-kit tests (TVM, Black-Scholes, bonds, CAGR, Sharpe — vs textbook values)
t node scripts/test-finance-math-kit.js
# Barcode-kit tests (QR/barcode decode round-trip, PNG + JPEG)
t node scripts/test-barcode.js
# Lazy tool dependencies stay out of the boot graph; first call of each tool still answers (boots a server)
t node scripts/test-lazy-deps.js

# @step 2: Offline suites (70 scripts, one process each)
# Demand-radar seller intel (signalType, near-threshold, noise flag, wallet-only — offline)
t node scripts/test-demand-radar.js
# What the demand report says is missing, against every tool this server can list (boots a free server)
t node scripts/test-demand-missing.js
t node scripts/test-wish-day-key.js
# Searches counted by topic: one per answer on three routes, cached ones too, numbers only, and what the paid report shows (boots a free server)
t node scripts/test-search-counts.js
t node scripts/test-search-record-opt-out.js
# Correctness corpus harness (expectation checking + outcome classification, offline)
t node scripts/test-corpus-harness.js
# Correctness corpus, tier 0: every pure-CPU tool on a SECOND input, values asserted (self-booted FREE_MODE, ~3 s)
t node scripts/test-corpus.js --tier 0 --concurrency 6
# Cross-surface pairs: pricing/openapi/manifest/models/route/find/wishes/radar must agree (self-booted FREE_MODE)
t node scripts/test-cross-surface.js
# MPP discovery offers and the live 402 tempo challenge share one predicate (offline)
t node scripts/test-mpp-discovery-agreement.js
# /openapi.json payment prose (MPP rails per route, creditsKey) read from the 402's own config (offline)
t node scripts/test-openapi-mpp-clause.js
# Util-kit tests (geo-distance)
t node scripts/test-util-kit.js
# webhook-verify: per-provider HMAC vectors, tamper, replay tolerance, secret never echoed (offline)
t node scripts/test-webhook-verify.js
# Burner sweep sizing: per-buy amount from the live 402, buys from the excess over the float (offline, no spend)
t node scripts/test-sweep-burner.js
# x-data kit (offline)
t node scripts/test-x-data-kit.js
# x-search-recent author and post histogram: counted on the final response, counts only (offline)
t node scripts/test-x-search-stats.js
# x-data daily ceilings: served past the alarm ceiling, refused at the hard one, 0 refuses all, both observers page (offline)
t node scripts/test-x-data-ceilings.js
# X reply watch: replies to our posts by conversation, problem and question rows kept for the operator, bounded spend, once a day (offline)
t node scripts/test-x-reply-watch.js
# Router per-minute spend ceilings: a purchase past the alarm ceiling is made and the word reads over, the stop refuses 429 before signing, the word clears after its hold, 0 refuses
t node scripts/test-router-spend-window.js
# b2b-enrich kit (offline)
t node scripts/test-b2b-enrich-kit.js
# OpenRouter attribution + composite accounting guard (offline)
t node scripts/test-openrouter-attribution.js
# alchemy-data kit (offline)
t node scripts/test-alchemy-data-kit.js
# token-top-traders kit (Swap logs to per-wallet rows, stubbed fetch, offline)
t node scripts/test-token-traders-kit.js
# llm-context kit (Brave grounding context, stubbed fetch, no live Brave call, offline)
t node scripts/test-llm-context-kit.js
# search-lite (Brave web search sample: validation + output shaping, stubbed fetch, no live Brave call, offline)
t node scripts/test-search-lite.js
# Paid-upstream leak guard (Brave — every metered route/pack must be skipped — offline)
t node scripts/test-brave-leak.js
# Derived CI-spend exposure: every paid key a TEST lane can reach must have its slugs bounded
t node scripts/test-ci-key-exposure.js
# Daily call budgets for every paid upstream (Brave, Alchemy, CoinGecko, OpenAI, Neynar)
t node scripts/test-upstream-budgets.js
# Per-caller call counts by UTC day for the on-chain data provider: labels, a deploy adds to the stored day, seven days of history
t node scripts/test-upstream-call-days.js
# Web answer usage record (figures only, kept across a restart) and its boot-time price floor (offline)
t node scripts/test-answer-usage.js
# Web answer output ceiling: an upstream that ignores every cap is cut at the priced output, shape kept (offline)
t node scripts/test-answer-ceiling.js
# Blocking-domains record and list: final answer only, digests not identities, threshold, window, cap, route on and off (boots free-mode)
t node scripts/test-blocking-domains.js
t node scripts/test-credits-ops-counts.js
# A credits key back after a long idle period: counted for the operator, served as any other, digests only with the network watch on (offline)
t node scripts/test-credits-key-watch.js
# The starter balance: each grant bound (mailbox ever, address, network, day total) with a control, one inbox in every spelling, never a sale, refund, top-up, wind-down or campaign, only at a first sign-in on the credits connector; the dispute funds-withdrawn backstop (offline)
t node scripts/test-credits-starter.js
t node scripts/test-upstream-hard-caps.js
# /api/gateway-status is public: verdicts only, never limits or balances
t node scripts/test-gateway-status-privacy.js
# /api/gateway-status legend: one sentence per status word from one table, every field and word the answer holds named in it, no figure (boots free-mode)
t node scripts/test-gateway-status-legend.js
# An owed card report refund reads on the refundsOwed word (a server boot on the file backends)
t node scripts/test-refund-owed-card.js
# Redis persistence as one word (INFO persistence parse, the monitor, the journal gate on a stub client, the heartbeat and Worker legs - offline)
t node scripts/test-redis-persistence.js
# SQL execution-certificate firewall (risk catalogue, false-positive guards, cert binding — offline)
t node scripts/test-sql-guard.js
# Outside PEM keys: an encrypted PEM is refused before any key read, every read carries an empty passphrase (offline)
t node scripts/test-caller-pem-key.js
# Whois RDAP bootstrap parser (IANA dns.json → TLD map — offline)
t node scripts/test-whois-bootstrap.js
# whois computed answer, no record fields copied, shared per-registry limits (offline)
t node scripts/test-whois-computed.js
# domain-availability against a stub RDAP bootstrap and registries (offline)
t node scripts/test-domain-availability.js
# one caller holds at most its share of a registry RDAP day; whois answers unregistered as 200 (offline + FREE_MODE boot)
t node scripts/test-rdap-caller-share.js
# B20 decode unit tests (offline, synthetic logs in both indexed layouts)
t node scripts/test-b20-decode.js
# Base activity via CDP SQL — guard/fail-safe paths (offline)
t node scripts/test-base-activity.js
# Tools catalog page tests (offline, fixture snapshot)
t node scripts/test-catalog-page.js
# Skill packs index page tests (offline, live SKILL_PACKS data)
t node scripts/test-skills-index-page.js
# Docs GitBook unification tests (offline, real wiki content)
t node scripts/test-docs-gitbook.js
# Operator revenue visibility (zero-revenue rail flagging + top-by-revenue vs top-by-calls, offline)
t node scripts/test-operator-revenue-visibility.js
# MPP marketplace page rendering tests (offline)
t node scripts/test-mpp-market-page.js
# Agent wish loop tests (caps, dedup clustering, rate limits, file cap, aggregate shape — offline)
t node scripts/test-wish.js
t node scripts/test-wish-served-scores.js
# Wish-board intent judgment: no key means no calls, a failing upstream changes no row, and no verdict can move a count (offline, stubbed)
t node scripts/test-wish-classify.js
# Discovery re-rank: build-vs-alias verdicts, no key means no calls, adverts never reach the build list, /api/find untouched (offline, stubbed)
t node scripts/test-discovery-rerank.js
# Typed judgment tool: the input caps ARE the margin guard, upstream bodies never reach the buyer, model-backed is declared (offline, stubbed)
t node scripts/test-judge-kit.js
# Long-context judgment: its own route priced from the body, TypeSafe's header on that route only, bounds, settle-first, wiring (offline, stubbed)
t node scripts/test-judge-long-context.js
# Loop gate: budget and iteration stops in code at the same price, repeats and near-identical outputs found lexically, every refusal a 400 and every model failure an uncharged 5xx,
t node scripts/test-loop-gate.js
# Judgment backends: order, the private-table bound on Luna, one answer shape per route, /v1/decisions wire (offline, stubbed)
t node scripts/test-judge-luna.js
# OpenAI's models over OpenRouter with OpenAI's own API as the fallback: same answers and errors, what is retried, what never is (offline, stubbed)
t node scripts/test-openai-upstream.js
# Judge timing: p50 and p95 per backend read and per walk, outcomes and fallbacks, on the operator view and an hourly log line (offline)
t node scripts/test-judge-timing.js
# The returning-wallet price: settings, routes never discounted, price math, the payment signer decides (never the hint), settle check, bounded ledger read (offline)
t node scripts/test-returning-wallet.js
# Steady outside buyers: two paid days in each of two weeks, by rail and by route, operator only (offline ledger)
t node scripts/test-steady-buyers.js
# The routes steady wallets pay onto the repeat-use list: verdicts, edits, and --write in a copy of the tree (offline)
t node scripts/test-steady-routes-to-repeat-use.js
# Decision-1: the shared client, the internal fallback at every Jev call site, the third paid backend and its private-table bound (offline, stubbed)
t node scripts/test-decision-one.js
# Wish-board input hygiene (a client bug is not market demand)
t node scripts/test-wish-hygiene.js
# The seller index's background passes share one event-loop turn: their slices together stay within it, on a stepping clock (offline)
t node scripts/test-background-turn.js
# The seller index's retained heap, postings and vocabulary stay flat across repeated crawl cycles once its bounded stores are full (offline)
t node scripts/test-index-cycle-growth.js
# The route index's packed postings (row ids in typed arrays) answer a 1,788-answer corpus as the reference lists did; a freed id waits for the queries before it (offline)
t node scripts/test-route-index-packed.js

# @step 3: Offline suites (4 scripts, one process each)
# Chain names (a rail we take money on must not report as a hex id)
t node scripts/test-chain-names.js
# FX failover (a fallback that only fires on ERROR cannot rescue SLOW)
t node scripts/test-fx-failover.js
# Metered upstreams (nothing that bills per call is reachable unbounded)
t node scripts/test-metered-upstreams.js
# Router gate needs breadth, not just a manufacturable count
t node scripts/test-sor-breadth.js

# @step 4: Offline suites (12 scripts, one process each)
# The media suites' image-ffmpeg run builds on exactly the Dockerfile's runtime base and its apt ffmpeg, refuses an unpinned base and a missing engine (offline, recording docker)
t node scripts/test-image-ffmpeg.js
# Rate limits are per-process; replicas must not multiply them
t node scripts/test-limiter-replicas.js
# Every test script is wired into CI (no orphaned suites)
t node scripts/test-ci-coverage.js
# EVM/Solana activity scan tests (offline, fixture Alchemy/RPC records)
t node scripts/test-chain-activity.js
# Compression-kit tests (gzip, gunzip, brotli, compress-compare — pure CPU, zip-bomb guard)
t node scripts/test-compression-kit.js
t node scripts/test-model-retirements.js
t node scripts/test-slow-origins.js
# Stats-kit tests (summary, correlation, regression, moving-average, outliers — pure CPU)
t node scripts/test-stats-kit.js
# Tollbooth atomic replay + origin binding (F05/F18 — Durable Object single-use claim + PoW origin/method binding — offline)
t node scripts/test-tollbooth-replay.js
# Tollbooth verifier timeout/cancellation (FR4-10 — x402VerifierFromExpress honors the AbortSignal; a late settle can't grant — offline)
t node scripts/test-tollbooth-verifier.js
# WordPress tollbooth plugin (static: skip rule reads what WordPress serves; verifier pass must be HMAC-bound to the request)
t node scripts/test-wp-tollbooth-plugin.js
# Every name a module uses is defined somewhere (TypeScript reads the modules)
t node scripts/test-undefined-names.js
