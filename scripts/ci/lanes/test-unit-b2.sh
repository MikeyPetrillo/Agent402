# Test list for the test-unit-b2 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-b2 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (55 scripts, one process each)
# Production image carries every script the server needs at runtime (derived from source, not listed)
t node scripts/test-image-runtime-scripts.js
# /api/pow/challenge envelope (free-tier gate — full shape + slug scoping + 404s)
t node scripts/test-pow-challenge-envelope.js
# wiki/Why-Pay-Here.md is generated from WHY_POINTS (scripts/why-wiki.js) and must stay current
t node scripts/test-why-wiki.js
# /api/pricing envelope contract (every scraper reads this — per-endpoint shape, slug uniqueness)
t node scripts/test-pricing-envelope.js
# /health envelope + .flags shape (boolean discipline locks the Yahoo-relay-flap class)
t node scripts/test-health-envelope.js
# EDGAR-kit tests (SEC ticker→CIK, filings, XBRL company-concept/facts/frames — live keyless APIs)
t node scripts/test-edgar-kit.js
# Form 13F data sets: index parser + bounded Range reads of a real in-memory zip (offline)
t node scripts/test-edgar-13f-datasets.js
# One pace for every SEC request: thirty calls at once all answer, at most eight starts a rolling second, the wait ends at the deadline, ceiling or signal (offline)
t node scripts/test-sec-rate.js
# Deploy quiet gate (outside-traffic lull incl. free/MCP calls, visibility, the ledgerDeadLetter hold, fail-open paths per check; offline)
t node scripts/test-quiet-gate.js
# Self-check policy (transient-filtering, timeout, unknown-slug — the prod tool-failure alarm — offline)
t node scripts/test-selfcheck.js
# /robots.txt policy (every LLM bot explicitly allowed, /api/ closed except the documented surfaces, sitemap URLs all allowed)
t node scripts/test-robots-policy.js
# Addresses we print that crawlers found dead: no address closes a sentence on the text files, tool text, OpenAPI descriptions or tool page tags; no placeholder address answers 404; the API explorer links tools by slug (booted)
t node scripts/test-printed-addresses.js
# The Related list on the transactions, chain, marketplace, tool directory, sell, changelog and report pages: once, before the footer, every link 200 under the heading its anchor states (booted)
t node scripts/test-related-links.js
# Crawl signals agree page by page: no crawl trap or open URL space indexable, Base node and article dates scoped, one sitemap list, no 404 canonical
t node scripts/test-crawl-signals.js
# Search landings for Form 4 insider trades and agent-to-agent payments: 200, title, canonical, source and not-advice lines, catalog prices, sitemap and llms.txt (boots FREE_MODE)
t node scripts/test-new-guides-2026-11.js
t node scripts/test-guide-tool-links.js
# Search landing for crypto history statistics: only routes whose answers are computed here, the source's credit and link, not-advice line, catalog prices, no figure and no series route named (boots FREE_MODE)
t node scripts/test-crypto-history-stats-page.js
# Buyer-question pages (no-signup payment, signed receipts, seller reliability, pay-per-crawl, model gateway, x402 vs MPP, SEC filings in Claude): 200, canonical, sitemap, llms.txt, short answer, catalog prices only, switch-true receipt copy, no market-price route (boots FREE_MODE)
t node scripts/test-aeo-pages-2026-12.js
# Buyer-question guides (SEC filings, crypto prices, web scraping, paid tools in an MCP client): buyer words in title and h1, sitemap, /guides, llms-full, catalog prices, FAQPage JSON-LD equal to the visible text, each curl runs; credits-on boot: card wording scoped, /credits says no crypto needed (boots FREE_MODE twice)
t node scripts/test-buyer-question-guides.js
# Machine catalogs in parts: /openapi.json?category= and ?tag= subsets, /tools/<category>.md within its size budget
t node scripts/test-agent-catalogs.js
# Agent-readable pages: every live tool's markdown copy (/tools/<slug>.md, Accept: text/markdown) within its budget, catalog prices, Vary and private negotiated caching, retired 410, guides and docs copies (boots FREE_MODE)
t node scripts/test-tool-markdown.js
# Negotiated pages' render cache: a burst renders a page once for 60 s, keyed by build, type and path; query, cookie, Authorization and operator reads bypass it; bounded (boots FREE_MODE)
t node scripts/test-page-render-cache.js
# /api/find envelope + top-1 ranking lock (per-row shape + known queries → known top slugs)
t node scripts/test-find-envelope.js
# Settlement-aware idempotency (FR4-01 — a non-200/unsettled response is NOT cached; @x402/express settles AFTER the handler)
t node scripts/test-idempotency-settlement.js
# One key, one payment: the same wallet's repeat under a fresh signature gets the first answer and is not settled; another wallet, body or route never reads it (paid boot, stub facilitator)
t node scripts/test-idempotency-same-payer.js
t node scripts/test-raw-body-digest.js
# agent402-client: a repeated call sends the same signed payment, and an uncharged failure frees the caps (paid boot, stub facilitator)
t node scripts/test-client-same-payment.js
# agent402-mcp paid from a wallet: the signed receipt, an uncharged failure, the same payment again after a lost answer (paid boot, stub facilitator)
t node scripts/test-mcp-wallet-paid.js
# Every package that pays: an answer cut before, after or inside its body is paid for once, never called unpaid, and collected by the same call (local stub seller)
t node scripts/test-lost-body.js
# A bought file is kept for a repeat, one that is not kept is never run or charged twice, on the real server and with the packages (local stubs)
t node scripts/test-kept-files.js
t node scripts/test-idempotency-inflight.js
# A charged answer past the inline bound is kept by reference and replayed; the bound covers every route maximum.
t node scripts/test-idempotency-large.js
# A large kept answer's encrypted durable copy: replayed after a restart, never plaintext in the bucket, a lost one owed once and held for review, a tampered one never served, bounded (stub bucket, offline)
t node scripts/test-idempotency-durable.js
# The settle-first resend count is read again under the claim: a stale read never runs past the bound (offline)
t node scripts/test-resend-count-under-claim.js
t node scripts/test-idempotency-pow-binding.js
# Gateway response cache is scoped to the payer who paid (a decodable header or another wallet reads nothing; real EIP-3009 signatures, offline)
t node scripts/test-gateway-cache-scope.js
# Image-kit tests (resize, convert, thumbnail — jimp, exact dims)
t node scripts/test-image.js
# Inline images (data: URL or base64): decoded-size 413 before decode, magic-byte and declared-type 415, header pixel-bomb 413, no lookup or fetch, the connector's large-body parser and the wallet-only image routes (offline, FREE_MODE boot, port 0)
t node scripts/test-inline-image.js
# jimp on the root zod 4 (no nested zod 3; outputs and option checks match the zod 3 baseline)
t node scripts/test-jimp-zod.js
# MCP search_tools — live-catalog smoke test (locks top-1 for agent queries)
t node scripts/test-mcp-search-ranking.js
# Report -> monitor upgrade loop (kind mapping, table-driven price, escaping, prefill-only deep link)
t node scripts/test-report-upgrade.js
# Model-written reports say so on every surface a person reads (storefront, viewer, samples, public pages, emails)
t node scripts/test-report-model-note.js
# Every number a report kit writes is traced to its synthesis material (offline)
t node scripts/test-report-grounding.js
# Every report kit serves model prose with no foreign link, image or active tag (offline)
t node scripts/test-report-prose-filter.js
# /llms.txt MPP/x402 dual-header reading note (issue #794 guidance, offline)
t node scripts/test-llms-mpp-header-note.js
# "Payment-nonce replay guard (M3 — Attack II: concurrent replay collapses to one grant, release-on-failure)"
t node scripts/test-replay-guard.js
# Two requests carrying one payment while the shared store answers one of them: one claim (offline, in-memory store)
t node scripts/test-replay-claim-race.js
t node scripts/test-payment-header-signed-fields.js
t node scripts/test-replay-topology.js
# "Replay guard with its shared store unreachable: long-running routes refuse 503 before any payment, fast routes keep the per-process claim (real server + stub facilitator - offline)"
t node scripts/test-replay-store-outage.js
# "agent402-client pays over MPP (real mppx fetch as the SDK's fetch; real server + stub facilitator — offline)"
t node scripts/test-client-mpp.js
# The MPP snippets the docs publish are run as written against a local paid server (offline)
t node scripts/test-doc-mpp-snippets.js
# "Facilitator diagnostics (an HTML error page must name itself: block vs rate limit vs origin failure, and never touch the response — offline)"
t node scripts/test-facilitator-diagnostics.js
# Facilitator access policy (open-mainnet startup warning, constant-time bearer compare; offline)
t node scripts/test-facilitator-access-policy.js
# agent402-mcp: a paid answer counts as read only once its reply was handed over (canceled, closed, killed; offline)
t node scripts/test-mcp-unread-reply.js
