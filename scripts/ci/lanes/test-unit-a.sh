# Test list for the test-unit-a lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-a N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (18 scripts, one process each)
# Wildcard route bypass closed (@x402/core 2.21.0 dotAll fix — percent-encoded line terminators can't skip payment on /api/convert/* — offline)
t node scripts/test-wildcard-route-bypass.js
# Wildcard route tags and challenge contract (clean-room behavior test, offline)
t node scripts/test-cleanroom-wildcard-tags.js
# Wallet-free trial (scope, bounds, never counted as revenue)
t node scripts/test-trial.js
# LLM gateway validation (OpenAI-compat tiers, caps, env-gated 503)
t node scripts/test-llm-gateway.js
# Timed-out attempt budget on chat, Messages and Responses, plain and streamed (offline)
t node scripts/test-llm-timed-out-budget.js
# Direct inference upstream: off by default, ZDR, fallback to OpenRouter, billed once (offline stubs)
t node scripts/test-direct-upstream.js
# Direct upstream price guard (offline): a per-call eligibility check against the listed prices of both routes and a private threshold; fails closed; measured backstop; word-only
t node scripts/test-direct-upstream-cost-guard.js
# Direct upstream daily spend and balance words: alarms only, a 402 balance refusal served by OpenRouter, pagers (offline stubs)
t node scripts/test-direct-upstream-spend.js
t node scripts/test-gateway-resilience.js
t node scripts/test-gateway-price-sort.js
# A ":tee" model is never answered by another one, and its errors and routes say so (offline stubs, one paid boot)
t node scripts/test-gateway-tee-models.js
t node scripts/test-upstream-refusal.js
t node scripts/test-llm-kit-spend.js
t node scripts/test-upstream-costs.js
t node scripts/test-ci-secretless-install.js
# Every workflow apt install goes through the bounded helper (offline)
t node scripts/test-ci-apt-bounded.js
# The apt helper adds the Ubuntu archive when an image lists no source for the package (stub commands, temp apt tree)
t node scripts/test-ci-apt-sources.js
# Gateway settle-failure breaker (per-payer + global refusal before any upstream call, finish-listener outcomes, source pins - offline)
t node scripts/test-gateway-settle-breaker.js

# @step 2: Offline suites (14 scripts, one process each)
# Economy history unit tests (daily upsert idempotency + week-over-week math — offline)
t node scripts/test-x402-economy.js
# The live CDP check excuses a kit failure only when the runner's direct read of CDP fails too (offline, stub reads)
t node scripts/test-cdp-direct-read.js
# /sitemap.xml coverage (every skill pack, sample tools, static surfaces, per-URL lastmod stable across boots)
t node scripts/test-sitemap-coverage.js
# Sitemap URLs are their own canonical; breadcrumb trails match their BreadcrumbList; one site entity in JSON-LD
t node scripts/test-seo-structure.js
# One sameAs profile list for every Organization in JSON-LD; the site entity names what it is
t node scripts/test-org-same-as.js
# Canonical host: canonical, og:url, JSON-LD, sitemap and the MCP server card all name BASE_URL's host; /about and /press
t node scripts/test-canonical-host.js
# The sitemap lastmod table matches git history (needs the full-depth checkout above)
t node scripts/test-page-dates.js
# /api/catalog-changes: addition days match the history of published-slugs.json (needs the full-depth checkout above); retired, repriced and query rules
t node scripts/test-catalog-changes.js
# Every route's 402 listing keeps its description and sample output against the merge base with main (two offline paid boots; needs the full-depth checkout above)
t node scripts/test-bazaar-listing-parity.js
# Protected tools (a private list, PROTECTED_TOOLS_JSON; not checked without it): nothing on it changed in place against the merge base with main (same checkout and install as above)
t node scripts/test-protected-tools.js
# A published package whose shipped files changed since the merge base with main has a new version (git diff only, no registry; needs the full-depth checkout above)
t node scripts/test-package-version-bump.js
# A large replay answer's reference never reaches the base build as a body: the base build's own middleware reads a store this tree wrote (needs the full-depth checkout above)
t node scripts/test-idempotency-large-rollback.js
# No suite rots with the calendar: named and newly dated suites run 40 days ahead through the clock-shift preload, a failure only shifted is date rot (needs the full-depth checkout above for the merge base)
t node scripts/test-date-rot.js
# Bing sitemap registration script: lists then submits only the missing feeds (stubbed, offline)
t node scripts/test-submit-sitemaps.js
