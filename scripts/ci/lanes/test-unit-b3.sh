# Test list for the test-unit-b3 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-b3 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (18 scripts, one process each)
# /api/skill-packs.json shape (what stdio agent402-mcp consumes at startup)
t node scripts/test-skill-packs-json.js
# /api/stats envelope (M2M economy counters — rail breakdown, revenue proof, tools floor)
t node scripts/test-stats-envelope.js
# Shared trial counter (a cap of 1 must mean 1 across replicas)
t node scripts/test-shared-limit.js
# A Redis that restarts is reached again by the same process: the shared counter, the cache and a store built at boot
t node scripts/test-redis-restart.js
# Store deadlines count loop time: an answer that landed while the loop was held is read, not a timeout
t node scripts/test-loop-deadline.js
t node scripts/test-loop-deadline-sites.js
# Tool pages backlink to the skill packs they belong to
t node scripts/test-tool-page-backlinks.js
# Tool pages: escaped examples, one h1, title/description bounds, sections
t node scripts/test-tool-page-content.js
t node scripts/test-tool-page-mpp.js
# Tool pages keep to a word budget: lead 45 prose words, body 250 (code, tables and the tool's own description left out; boots FREE_MODE with MPP and Tempo configured, offline)
t node scripts/test-tool-page-words.js
# Guide and related-tool links over every tool page, held to totals with the launch switches on, wallet button on and off (own boots, offline)
t node scripts/test-tool-page-links.js
# A directory row shows a tool's one line: a whole sentence within the word budget, never a cut ending in an ellipsis (category pages, /markets; boots FREE_MODE)
t node scripts/test-tool-lines.js
# No page module or wiki page puts a wallet key on a command line; the seven that did show the setup command (offline)
t node scripts/test-no-key-on-command-line.js
# /weather lists every weather kit tool, prices and requests read from the catalog, with the source credit (offline)
t node scripts/test-weather-page.js
# /tempo and /alerts read their switches, /pricing, /start and /how-to-pay name the many-calls ways and the wallet prices only while on, prices from the catalog (boots FREE_MODE)
t node scripts/test-buyer-path-pages.js
# The blog posts that read a switch are listed, fed, in the sitemap and served only while it is on (boots FREE_MODE)
t node scripts/test-blog-switched-posts.js
# Explainers, guides, /crawler, /contribute and /markets keep to a prose word budget under their count before the trim (boots FREE_MODE)
t node scripts/test-explainer-page-words.js
# Every tool category is a CATEGORIES key (breadcrumb + category page), decide included (offline + booted)
TARGET_URL=http://localhost:3000 t node scripts/test-tool-categories.js

# @step 2: Offline suites (60 scripts, one process each)
# Static page renders smoke (every HTML surface returns 200 with the right page-specific title)
t node scripts/test-static-pages.js
# Rendered prose and the wiki: no spaced hyphen as a dash, no bare ampersand, routes and setting names set as code (boots FREE_MODE)
t node scripts/test-rendered-copy.js
t node scripts/test-detail-page-heads.js
# The free tool pages, the x402 stats page, the chrome with no style attribute and the seller card reputation link (offline)
t node scripts/test-free-tool-pages.js
# Tool card previews on /tools and /free-tools: each committed answer still matches its tool's example input and shape; network tools show their published example, never a call (free-mode boot, port 0)
t node scripts/test-tool-previews.js
# WebMCP page tools: catalog.search, catalog.find and proof-of-work tools only, registered only where the model-context API exists, free tools run on a solved proof of work (free-mode boot, port 0)
t node scripts/test-webmcp-tools.js
# The shell moves every page body's style attributes into the page's stylesheet; selectors that read inline text read data-style too (offline)
t node scripts/test-style-attributes.js
# The page policy names each stylesheet the server wrote by hash, never 'unsafe-inline'; no template writes a bare <style>, no page script a style attribute (offline)
t node scripts/test-style-hash.js
# Home, /sell and /docs read as short answers first: at most 50 words of paragraph above the first h2 and 700 words in view (boots FREE_MODE, offline)
t node scripts/test-hub-page-words.js
# The one word counter behind the page budgets, each mode pinned on fixed HTML (offline)
t node scripts/test-page-words.js
# A failed-call not-charged claim on a served page carries the settle-first sentence beside it, read from the rendered text (boots FREE_MODE, offline)
t node scripts/test-not-charged-rendered.js
# Every served page with an AGENT_KEY placeholder shows where to get a wallet (/start#fund and `agent402-mcp wallet new`), read from the sitemap (boots FREE_MODE, offline)
t node scripts/test-get-a-wallet.js
# The brand mark: /logo.png serves the committed PNG, /logo.svg the vector of the same art (shapes only, its colors and dot read from the PNG), /favicon.svg, the nav and footer mark and the live brand.svg its crop; only versioned icon URLs are immutable (boots FREE_MODE, offline)
t node scripts/test-logo-png.js
# Page weight: each site page's first-visit transfer inside its budget, the font set inside one budget, and no committed media over its kind's budget or 2 MB (boots a real server, offline)
t node scripts/test-page-weight.js
t node scripts/test-page-weight.js --self-test
# Motion tokens (DESIGN.md "Motion"): token rules, reduced motion at 0ms, no literal time in any page module or browser script (offline); in an unsharded lane, so the plain run and its self-test stay together
t node scripts/test-motion-tokens.js
t node scripts/test-motion-tokens.js --self-test
# Integration + learn pages and /llms-full.txt: 200, unique title, one H1, canonical, BreadcrumbList, in both sitemaps; llms-full lists every catalog route (boots a real server, offline)
t node scripts/test-integration-learn-pages.js
# Developer-docs code samples match the packages they import
t env TARGET_URL=http://127.0.0.1:3000 node scripts/test-doc-snippets.js
# Section Open Graph cards: every section page derives its own og:image, tool pages keep theirs, every card SVG well-formed (2026-09-14)
t node scripts/test-og-cards.js
# SEO meta ratchet: title <= 70, description <= 165, exactly one H1, canonical on every hand-written page (reader pass 2026-09-08)
t node scripts/test-seo-meta.js
# The /search page: a GET form over tools, guides and docs rendered without script; a hostile query echoed escaped and cut to the cap; results noindex and canonical to the bare page; the sitemap holds /search once and no result URL; a search records no wish and spends the uncached-search allowance (boots a FREE_MODE server)
t node scripts/test-search-page.js
# Thin pages: a chain page with no outside seller and no settled outside call names /marketplace as canonical and leaves the sitemap, one with its own data keeps its own; a sample of every sitemap family is its own canonical (boots a FREE_MODE server)
t node scripts/test-thin-canonical.js
# Operator auth (A402-07 no ?token= query; session cookie + header; hardened cookie flags — spawns child)
t node scripts/test-operator-auth.js
# Repeated wrong credentials (operator token and login, credits keys, connector tokens and code exchange, wallet sign-in, seller owner proof) are slowed or refused after a stated count keyed past the address where an identity exists, and a correct caller elsewhere is still served; the caps are printed (port-0 boots - offline)
t node scripts/test-repeated-signins.js
# Refused payment credentials on every priced route: junk PAYMENT-SIGNATURE, X-PAYMENT and Authorization Payment headers read 429 past the per-address budget and stop reaching the facilitator; a payment that verifies never spends it (paid boot, stub facilitator, offline)
t node scripts/test-refused-credential-throttle.js
# The operator access record: wrong credentials, sign-ins, sign-outs and operator writes kept 90 days with the client as a keyed hash, no token or session material, a bounded row count that drops failures first, and a daily prune (offline)
t node scripts/test-operator-access-record.js
# An operator credential used for the first time, from a new country or signed in from a new network pages; the owner's known places, a passkey on a new network, automation and an expired cookie do not (offline)
t node scripts/test-operator-sign-in-watch.js
# The sign-in record: buyer sign-ins on the balance page, the connector and wallet sign-in, and the grants and credits keys revoked, kept 90 days under keyed digests of the client and the account, bounded with refused rows shed first, a daily prune, read on an operator route (offline; boots a FREE_MODE server)
t node scripts/test-sign-in-record.js
# Secret compares: every token, secret, signature and MAC compare in src/ goes through src/secret-equal.js (SHA-256 of both sides, then timingSafeEqual, so the time says nothing about either length); the scan fails timingSafeEqual elsewhere, a === with a secret-named operand, and a digest compared with === (offline)
t node scripts/test-secret-equal.js
# Every route the booted router registers under /__operator refuses a caller without the token
t node scripts/test-operator-routes-refuse.js
# Per-actor operator tokens: rules and their refusals, a scoped actor read on its path and answered as no credential elsewhere (counted as fail-scope), the shared token until OPERATOR_LEGACY_TOKEN=off, the actor table held to the workflows and the routes (port-0 boots)
t node scripts/test-operator-actors.js
# Operator passkeys: the WebAuthn checks with a software authenticator (origin, rpId, UV, challenge reuse and expiry, counter regression), enrollment and removal rules, token sign-in refused once a passkey exists, header automation unchanged (offline, then port-0 boots)
t node scripts/test-operator-passkeys.js
# Paid router call report: outcomes, totals per outcome and seller, ours vs outside, no payer whole, operator only (seeded, then booted)
t node scripts/test-router-calls.js
t node scripts/test-operator-sales-views.js
# Buyer origin: the private setting checked strictly, Referer, Origin and User-Agent matched to a label only, marketplace and AWS sales read from the rail, the operator count per origin (offline, then paid port-0 boots)
t node scripts/test-buyer-origin.js
# Operator sales range: rows with tx for at most 31 days, cursor paging, payer case rules, groups by count and sum, every parameter checked, bounded walk, reads only (seeded, then booted)
t node scripts/test-operator-sales-range.js
# No repository, build, state or backup file is served, and no error answer carries a stack (boots a FREE_MODE server)
t node scripts/test-exposed-files.js
# SQL in src/ binds caller values as parameters; no template interpolates one (static)
t node scripts/test-sql-interpolation.js
# The pre-launch security checklist: every covered item's guard still exists, holds its assertion and runs in CI (static)
t node scripts/test-security-checklist.js
# Probe-only credential: STATUS_PROBE_TOKEN opens POST /api/status/probe and NOTHING else, the operator token still works there, and the narrow gate is wired to one route (boots a
t node scripts/test-status-probe-token.js
# The status Worker's paid-call challenge: STATUS_PROBE_TOKEN gets a low-difficulty challenge on the probe slug only, its call is booked internal, the mark cannot be forged or
t node scripts/test-status-probe-pow.js
# /openapi.json header parameters (Idempotency-Key on every op, X-Pow-Solution only where PoW-eligible)
t node scripts/test-openapi-header-params.js
# Process lifecycle (A402-10 SIGTERM drains + exits 0; uncaught exception is fatal + exits non-zero — spawns child)
t node scripts/test-shutdown.js
# SIGTERM closes the listener at once and drains in-flight (the replacement is already serving when the signal lands; deadline fits the Railway grace)
t node scripts/test-drain-on-sigterm.js
t node scripts/test-db-status.js
t node scripts/test-db-init-retry.js
# Search data pipeline: JWT, GSC pagination/backfill, Bing parsing, idempotent upserts, weekly summary, IndexNow helpers, operator routes 404 without auth (stubbed, boots a server)
t node scripts/test-search-data.js
# The Stellar facilitator's fee account is a spending wallet; its low-water alarm must never report "ok" off an unreadable balance or a stranger's /health
t node scripts/test-stellar-facilitator-status.js
# Facilitator gate scoping stays honest (its tests import nothing outside facilitator/)
t node scripts/test-ci-facilitator-scope.js
# A composite report is refused (503, not charged) while draining - a late request on a busy keep-alive socket must not start a 4-minute run into the deadline
t node scripts/test-drain-refuses-composites.js
# the Python packages ship py.typed and keep test.py out of the sdist (offline)
t node scripts/test-python-package-contents.js
# site surfaces from one free-mode boot: distinct tool names, feeds, manifest, page headers (port 0, no network)
t node scripts/test-site-surfaces.js
# per-package version tags at the publish commit (stub gh and stub registry on port 0)
t node scripts/test-package-tags.js
# wiki reference pages (model provider, Stellar facilitator, glossary) match the code (offline)
t node scripts/test-wiki-reference-pages.js
# The pages nobody plans to see: a route that fails answers the site's own error page or JSON with a request id, nothing of the fault and no cache; a search with no match says so; the 404 page (FREE_MODE boot with a test preload, offline)
t node scripts/test-error-pages.js
# The status Worker's optional push channel (ALERT_WEBHOOK_URL): off when unset, one JSON POST for production down and the money checks, fixed words only, a failed receiver changes nothing (loopback receiver, stubbed fetch, offline)
t node scripts/test-push-alert.js
# The rollback plan script prints the previous deployed commit and the exact commands for both routes, picks it from finished deploy runs only, and runs nothing (stubs, offline)
t node scripts/test-rollback-plan.js
# The report-quality run's spend cap (list prices; a report past it is not asked for and the run fails) and its weekly schedule, off unless REPORT_QUALITY_WEEKLY is on; the listing pass keeps its own schedule (offline, nothing spent)
t node scripts/test-report-quality-cap.js
# The golden run of /api/decide: its spending cap on metered cost (an unmetered call counts at the ceiling), its pass floor, and its weekly schedule, off unless DECIDE_GOLDEN_WEEKLY is on (stub target on loopback, nothing spent)
t node scripts/test-decide-golden-cap.js
# No number a caller sends holds the process: every free tool on its example with each number replaced by zero, negatives, fractions and huge ones, in worker threads with a deadline (offline)
t node scripts/test-free-tier-endless.js
