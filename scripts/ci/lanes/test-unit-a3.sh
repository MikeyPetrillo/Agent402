# Test list for the test-unit-a3 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-a3 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (58 scripts, one process each)
# /api/route neutral cross-seller router envelope (per-row shape, include filter, missing-query)
t node scripts/test-route-envelope.js
# Tool correctness regressions (20 wrong-answer bugs from the review; boots free-mode, TZ=UTC)
t node scripts/test-correctness-fixes.js
# Find ranker — live-catalog smoke test (boots free-mode, locks top-1 for agent queries)
t node scripts/test-find-ranking.js
# /api/find and a stated conversion direction
t node scripts/test-find-direction.js
# /api/find: past find-misses a catalog tool answers rank it first and read as served (scripts/fixtures/find-misses.json)
t node scripts/test-find-misses-corpus.js
# /api/find and catalog.search: top-1 and top-3 hit rates over the search-quality corpus hold their floors, overall and per area (scripts/fixtures/find-quality-corpus.json; booted, free mode)
t node scripts/test-find-quality.js
# Tool page text: a page summary fits 120 words with a short first sentence and keeps the description's credits and markings; listings keep the full description (booted, free mode)
t node scripts/test-description-length.js
# Price comparisons in tool text: every discount, cheaper, lower-priced, fraction-of or N% off sentence in a description, page summary, tool line or find phrase has a registered proof computed from the live catalog prices; a from price is one a served request pays (booted, free mode)
t node scripts/test-price-comparisons.js
# /api/find and catalog.find: a search with the operator token records no find-miss; Vary and no-store on the header (booted)
t node scripts/test-find-operator-quiet.js
# Free routing counts: /api/route, /api/find, /.well-known/search, catalog.find/search/call bump one per-day counter per answer; own traffic and refusals bump nothing; operator route only (booted)
t node scripts/test-free-routing-counts.js
# /.well-known/search: GET and QUERY rank as /api/find, Markdown, 400/405/413/415, wish and limit shared with /api/find, page head tags (booted)
t node scripts/test-well-known-search.js
# /.well-known/api-catalog and /.well-known/agent-skills/index.json: every address named answers with the type stated, the skill digest is the served file's, hosted and self-hosted (booted)
t node scripts/test-well-known-indexes.js
t node scripts/test-home-markdown.js
# Sponsored listings, offline: the fee (list + 50%), campaigns only as a first call paid by card or credits, labeled placement apart from results, the redemption as the allowance's unsettled grant, the caps, no cash path, copy read from the switch
t node scripts/test-sponsored-listing.js
# Sponsored listings, booted: switch off is byte-identical with a campaign staged; on, one labeled ad after results on /api/find, /.well-known/search, /search and the connector, organic order unchanged, opt-outs, pause/resume/end, operator routes 404 without the token
t node scripts/test-sponsored-listing-serve.js
# Sponsored first call on credits, booted paid: the first call is waived (no debit, no hold, budget drawn once) whether the sponsored close or the credits gate hears the end first; the second call is debited
t node scripts/test-sponsored-credits-serve.js
# Sponsored credits budget on a disputed key: settled by the dispute, never booked or kept owed; refunded or disabled keys stay owed (real credits store, offline)
t node scripts/test-sponsored-disputed-budget.js
# Seller ads, offline (stub Stripe, stub site, moved clock): order to end; refused before payment; a payment decided once; a full board and a late payment; refunds of unused days, sent again, booked owed; pause, switch, dispute, daily check, retention; hostile words
t node scripts/test-seller-ads.js
# Seller ads, booted (stub Stripe, seller site and sanctions list): off is byte-identical with a paid ad in the store; on, order, proof, checkout, double webhook, one labeled ad after unchanged results on every surface, link, private page, operator pause and refund
t node scripts/test-seller-ads-serve.js
# USDC beside the card on a seller ad's checkout, offline (stub Stripe, real webhook handler and routes): where it is offered, late, failed, expired, repeated and out-of-order events, wrong amounts, no start before payment and approval, refunds sent only by the operator's request, texts
t node scripts/test-seller-ads-usdc.js
# A seller ad's payment that did not go through, offline (stub Stripe, real signed webhook, real routes, one boot): a declined card, a blocked payment and a card page that ran out are kept as one coarse word, a time and a count; the seller is told nothing was charged and how to try again, never why; the operator's list, page and status word count them; no failed payment closes an order; fresh card pages bounded per order
t node scripts/test-seller-ads-failed-payment.js
# Seller lookup on /api/find, /.well-known/search, catalog.find and catalog.search: a seller's name, host or payTo gets a seller block (listed or not, verdict link, how to list) and records no wish; tool queries unchanged (offline + booted)
t node scripts/test-seller-lookup.js
# /openapi.json coverage (every CATALOG tool has a path + operationId + x-price)
t node scripts/test-openapi-coverage.js
# /openapi.json stays under its byte limit and says what /openapi-full.json says on every operation: price, networks, MPP offers, inputs (boots paid mode, offline)
t node scripts/test-openapi-compact.js
# /openapi.json is built ahead of its first reader, in short turns after the server listens (booted)
t node scripts/test-openapi-ahead.js
# /openapi-full.json schemas: every operation's request and answer schema present, compiling under 2020-12, examples valid, GET tools declare every input (boots free-mode)
t node scripts/test-openapi-schemas.js
# agent402-mcp's pre-payment required-field check refuses no published example and no served corpus case; a required field sent under an accepted name counts (boots free-mode)
t node scripts/test-mcp-required-served.js
# MCP prompts/list + prompts/get (one prompt per skill pack; substitution renders)
t node scripts/test-mcp-prompts.js
# MCP outer transport limits (R-11 — per-IP cap + concurrency ceiling bound floods before server/transport allocation — spawns child)
t node scripts/test-mcp-limits.js
# Hosted connector limiters count a signed-in request on its account and every other on its address (an IPv6 /64): two accounts behind one address hold their own buckets, each no larger than an address's (offline, bare express + mountMcp)
t node scripts/test-mcp-account-limits.js
# A paying call meets no request limit on the hosted connector (credits sign-in, x402 or MPP in _meta, well past both counts); an unpaid caller is still 429; a payment-shaped call that reaches no paywall is unpaid; refused payments are counted and a flood of them is 429 before any paywall is asked; the route's own answers are not counted (offline, bare express + mountMcp, stubbed paywalls)
t node scripts/test-mcp-paying-calls.js
# A paid tool asked with no payment and a free tool past its limit on the hosted connector say the next step with a link that opens on a phone (/start#phone and /start#fund, or the credits connector sign-in only while credits are on sale and the sign-in is on), the limit says when it resets in words, the transport 429 too (two FREE_MODE boots, port 0)
t node scripts/test-refusal-next-step.js
# Hosted connector bounds: a free answer past the size ceiling is cut to valid JSON with answerBound fields, catalog.search holds its row maximum for any limit, a refusing limiter
t node scripts/test-mcp-answer-bound.js
t node scripts/test-mcp-find-route-across.js
# Hosted connector and revenue view error text: a configured key or a database URL's password an error quotes never reaches an answer, the reason stays (offline, bare express + mountMcp)
t node scripts/test-mcp-error-redaction.js
# x402 MCP transport codec: payment-required and invalid-payment results with MPP _meta kept byte for byte (x402/ keys never merged), _meta payment reader refuses malformed input as 400 with size and depth bounded before serialization, PAYMENT-SIGNATURE and PAYMENT-RESPONSE round trips through @x402/core, the official @x402/mcp client (installed --no-save by the step before) pays and re-signs against it (offline, in-memory)
t node scripts/test-mcp-x402.js
# x402 MCP wire on the hosted connector: a flagship's first ask carries the twin's PaymentRequired beside the MPP challenges, the official @x402/mcp client (installed --no-save by the step before) pays it and reads the settle receipt, memory.read keyed on the signed payer, replay refused, settle failure and error answers unsettled with no output, MPP wins when both are sent, a free tool at its limit offers x402, paid calls meet their own larger per-IP transport limit, the copy names only the wires offered (paid boot, stub facilitator, in-process mounts)
t node scripts/test-mcp-x402-connector.js
# The connector's one live purchase per push run (owner decision): push runs of main or the dev branch only, never a fork, the burner key in that step alone, a hard per-run cap, nothing under the burner's low-water mark, one signature (offline, stub client)
t node scripts/test-mcp-live-purchase.js
# x402 PaymentRequired as structuredContent: every flagship's ask carries it (it validates against the listed outputSchema), catalog.call's envelope does not, and the reference SDK clients (v1 and v2, tools listed) read every unpaid ask as an isError result, never -32602 (paid boot, decide listed, stub facilitator, loopback only)
t node scripts/test-mcp-x402-structured.js
# A paid replay the hosted MCP connector stopped waiting for: the call id rides only the genuine marker, a settled answer the connector never read is booked as owed in either order (an event-loop stall reproduced over the real loopback client), one outcome per call, bounded entries, server and connector wiring pins (offline, port 0)
t node scripts/test-mcp-loopback-cut.js
# Connector sign-in (OAuth 2.1, MCP_OAUTH=on): a grant's daily cap on the key's own record, frozen and disabled keys refuse; switch off = every route 404 and unauthenticated /mcp byte-identical but for a paid refusal's next-step sentence; PKCE S256 only, exact redirect_uri, state, single-use short-lived codes, refresh rotation with reuse revoking the grant, consent page unframed with CSRF, email code tries and lockout, buy by card, paid calls held and debited from credits, cap and identity-bound and third-party refusals, connected apps list, cap and revoke, limits from the environment (paid boot, Stripe stub, mail sink)
t node scripts/test-mcp-oauth.js
# Revocation ends sessions opened before it: a revoked credits key ends its connector grants' access and refresh tokens, a revoked grant ends both, an operator sign-out or token rotation ends older sessions, a wallet sign-out ends that session, each with a live control (port-0 boots - offline)
t node scripts/test-session-revocation.js
# The token endpoint's per-app counter cannot be spent by a stranger: junk token requests naming an app's client_id from two other networks leave that app's refresh and code exchange at 200, while guesses from one network stay refused within the per-network bound (paid boot, TRUST_PROXY_HOPS=1, Stripe stub, mail sink, port 0)
t node scripts/test-mcp-oauth-token-lockout.js
# Connector sign-in pages as a person and a screen reader meet them: one h1 per step and on the error page, error lines with role=alert tied to their field and in the error color after the cascade, a lockout that disables the code form and offers a new code, Allow before Deny, the balance page linked, no key named (paid boot, Stripe stub, mail sink)
t node scripts/test-mcp-oauth-pages.js
# Starter balance never a sale, booted: a first connector sign-in's starter balance pays real credits calls (connector and direct key) that write no sales-ledger row, no PostHog settlement, no paid stats, funnel or traffic figure, with a bought balance as control (paid boot, Stripe stub, mail sink, port 0)
t node scripts/test-credits-starter-boot.js
# Credits connector: every answer paid from credits ends with what the debit took, never a balance, never a charge a header names; a long tool answers with a private link, held then debited only on success (real connector, loopback and credits gate over a file store, port 0)
t node scripts/test-mcp-credits-connector.js
# The A2A 1.0 endpoint over the connector's loopback and credits gate: protocol shapes, errors, tasks, limits, settle outcomes (offline)
t node scripts/test-a2a-endpoint.js
# The A2A endpoint on paid boots, switch on and off: discovery to a paid result, one settlement (stub facilitator)
t node scripts/test-a2a-paid.js
t node scripts/test-a2a-debit-paths.js
# Every way a paid A2A call can fail, six at once on the real server from a wallet: each charge has its answer or its debt (stub facilitator, file stores)
t node scripts/test-a2a-money-paths.js
# A paid A2A task and the message that paid for it last their 30 minutes, whatever the header and the number of tasks; a full server refuses before the payment (stub facilitator, memory)
t node scripts/test-a2a-retention.js
# Directory connector (/mcp/claude): the allowlist cleared and inside the directory policy, a tool of each denied class refused even when the allowlist names it, the served list, instructions and search held to it, each allowed tool served and charged from credits, a denied slug, a catch-all call, an unlisted input and a payment in the call refused with nothing charged (real kit definitions, real connector and credits gate, port 0)
t node scripts/test-claude-directory.js
# The same with by-use billing on (METERED_MEDIA and GATEWAY_METERED_BILLING): a route that settles what it used is listed "up to" its price, and only then
t env METERED_MEDIA=on GATEWAY_METERED_BILLING=on node scripts/test-claude-directory.js
# Directory connector's documentation page (/connectors/claude): the served tool list and prices derived, the model-backed tool marked, sign-in, credits, cap, data handling and support named, no wallet or crypto wording whatever CREDITS_CRYPTO says, noindex (offline)
t node scripts/test-claude-directory-page.js
# The same page with by-use billing on: its prices agree with the connector's listing
t env METERED_MEDIA=on GATEWAY_METERED_BILLING=on node scripts/test-claude-directory-page.js
# Credits connector descriptions: no tool, catalog.search or catalog.find row an app signed in to credits reads tells a wallet how to pay, the wallet connector keeps the catalog's text, and every catalog description is clean after the rewrite (offline connector, then one free-mode boot)
t node scripts/test-credits-description.js
# Class guard, per-key limits: every spelling of an address or mailbox is one key, every limiter in src/ registered with its identity, and the limiters batches 6 and 7 touched hold their bound rotated across a /64, a /48, mailbox spellings and payment headers, sequentially and in parallel (offline, bare express, port 0)
t node scripts/test-limiter-identity.js
# Class guard, per-address keys: no key in src/ is built from the raw client address (a template, a Map, a counter or digest) unless folded through limiterKey, every handoff that keys on an address inside folds it, and the cheap ones are driven rotated across a /64 with another /64 and IPv4 as controls (offline)
t node scripts/test-address-key-fold.js

# @step 2: Offline suites (65 scripts, one process each)
# /llms.txt content lock (tool count + discovery URLs + PoW/MCP/wallet signals)
t node scripts/test-llms-txt.js
# Every HTML page names /llms.txt (head link + Link header); /api/pricing and the x402 manifest name EVM-only routes
t node scripts/test-llms-link.js
# Copy about paying on the hosted MCP connector names the wires that boot takes in the call and no other: /llms.txt, /agents.md, /how-to-pay, /quickstart, /learn/mcp-payments, /integrations/mcp and the agent-hosts guide against the connector's own instructions, descriptions, payment.info and first ask, on a paid boot with MPP, a paid boot without, and FREE_MODE; static trees name x402 wherever they name MPP on the connector (three boots, stub facilitator)
t node scripts/test-connector-pay-copy.js
t node scripts/test-start-page.js
# /recipes: prompts to copy, each tool linked, free exactly for proof-of-work tools and every paid price the catalog's (never typed), model-backed labeled, the paid line reads the credits switch; on a FREE_MODE boot each prompt's tool answers through /mcp (free ones run, paid ones name the printed price), and the page is in the sitemap, /llms.txt and the page dates
t node scripts/test-recipes-page.js
# Front-door card path: with credits on sale the first screen of /, /start, /pricing and a tool page (inside <main>, before the fold marker) offers card, the home page shows both pay doors and the tool page the credits connector address; with credits off none of them names card (two FREE_MODE boots, port 0)
t node scripts/test-front-door-card-path.js
# Default payer, server side: the free payee screen answers yes or no only (503 never reads as not listed), the purpose=pay seller check is counted with an install digest only, the card funnel events are a closed list, and README, the wiki, /terms and /privacy carry the lines the default payer needs (offline plus one FREE_MODE boot, port 0)
t node scripts/test-default-payer.js
# Sponsored first call on a Tempo pull: a sender the gate marked unverified (a multisig envelope's own named account) never claims the once-per-wallet offer; the verified sender and every other rail are judged as before, and server.js asks before every claim (offline)
t node scripts/test-sponsored-tempo-sender.js
# The free one-time Onramp link for a short local wallet: off unless all three Onramp settings are set (a 404, and /llms.txt, /openapi.json and /api/pricing byte for byte the same on and off), the token request signed for exactly its method, host and path with one address and no client address, 400 before minting, 429 limited, 503 naming no address (offline plus two FREE_MODE boots, port 0)
t node scripts/test-onramp-session.js
# Base58 case flips: a negative "another casing is another address" check flips a letter whose other case is base58 too (o, i and L leave the alphabet), and no suite flips one letter by hand (offline)
t node scripts/test-base58-case.js
t node scripts/test-own-origin-only.js
# No third-party seller host or counterparty name in any tracked file (hashed list)
t node scripts/test-no-third-party-names.js
# No hidden character (TAG text, zero-width, bidi, variation-selector carrier, soft hyphen) in an instruction file: CLAUDE.md, .claude, wiki, docs, READMEs, the MCP instructions module
t node scripts/test-hidden-chars.js
# A wait for an outcome runs under a deadline of wall time (waitUntil), never a counted run of pauses a loaded runner cuts short; quiet periods and retries named with reasons (offline)
t node scripts/test-wait-deadlines.js
# A payment log line in src/ prints a wallet by its first characters only (shortPayer), outside a reasoned allowlist (offline)
t node scripts/test-log-payer-short.js
# US spelling in public copy: README, wiki, docs, package READMEs, legal and guide pages, tool descriptions (offline)
t node scripts/test-us-spelling.js
# No filesystem path built from a URL pathname (percent-encoded: a checkout path with a space breaks) and no hand-made file:// entry check, in every source tree (offline)
t node scripts/test-no-url-pathname.js
# CHANGELOG.md and the /changelog page agree: no duplicated page item, and every dated group from 2026-11-05 on is in both with the same item counts (offline)
t node scripts/test-changelog-parity.js
# A changelog entry about something a switch sells is on /changelog and its feed only while the switch is on.
t node scripts/test-changelog-switched.js
# /changelog shows the recent entries and /changelog/archive every older one, by month; the archive is linked, served and in the sitemap with a lastmod (port-0 boot)
t node scripts/test-changelog-archive.js
# The release job cuts package.json's version from its changelog section when no release exists; the top heading is that version (offline, stub gh)
t node scripts/test-github-release.js
# The wiki mirror publishes from main only (push trigger and job guard)
t node scripts/test-wiki-sync-main.js
# Markdown links in README, wiki, docs and package READMEs resolve: files, anchors, wiki pages, links into this repo (offline; the external check is doc-links.yml, weekly)
t node scripts/test-doc-links.js
# The OpenAPI info.version and the A2A card version are package.json's
t node scripts/test-server-version.js
# README and wiki facts held to their source: pack floor, report range, Decide settings, Start here, rails example, config reference links
t node scripts/test-readme-facts.js
# Sample report citations were checked; a source that no longer answers is an archived copy or marked, never a dead link
t node scripts/test-sample-citations.js
# /llms.txt links every published framework package
t node scripts/test-llms-packages.js
# NOTICE, the README, CONTRIBUTING.md and /llms-full.txt carry one ownership sentence, word for word (offline)
t node scripts/test-ownership-statement.js
# Seller text on the agent-read JSON surfaces is cleaned and capped at serve time; a flagged listing is marked and served without its description
t env AGENT402_SHOW_ROUTER=1 node scripts/test-listing-text-serve.js
# Imperatives aimed at the agent are withheld by structure; every real listing of the crawled-index fixture is served as before.
t node scripts/test-listing-agent-imperatives.js
# Seller text reaches agents only inside the sellerProvided envelope on every surface (rows, detail, snapshot, MPP, sellers.list fenced text, decide prompts)
t env AGENT402_SHOW_ROUTER=1 node scripts/test-seller-provided-envelope.js
# Seller text is judged as served, after every drop, cut and join: joined sentences, joined names, fields side by side; every envelope is built by sellerProvided (offline)
t node scripts/test-served-text-screen.js
# Identifier fields (networks, currencies, offer tokens) are served only by closed grammars, and free text is read through one tokenizer before one verdict; 30 real rows serve as before (offline)
t node scripts/test-seller-text-grammars.js
t node scripts/test-router-envelope-readback.js
# No seller-text screen (aim, name, address, listing, MPP) holds the loop on 1,990 to 100,000-character hostile text, ASCII or not (offline)
t node scripts/test-redos-seller-text.js
# Every public reader of seller text serves it screened: one set of hostile sellers in every store, then every public GET route in the source, the seller tools and sellers.list (boots a server)
t node scripts/test-seller-text-readers.js
# A Solana payee our board never saw settle is served only in sellerProvided (the base58 decode admits a phrase); a settled one, EVM and Stellar payees are served as before; the stored rows, the Solana scan list and the router keep the raw payee, and route-execute buys from a proven Solana seller (offline)
t node scripts/test-solana-payee-serve.js
# A directory row read back from the state database shows the crawled host, never a stored seller name (offline)
t node scripts/test-directory-stored-name.js
# An operation's OpenAPI externalDocs.url is kept only as a same-host https link and served as sellerDocsUrl on /api/index?seller= alone, withheld on a flagged row (boots a server and reads every other surface)
t node scripts/test-seller-docs-url.js
# Seller reputation: scoring math and minimum samples, the fold (our own failed reads, robots, registry-only records and verdict-less probes left out), store bounds, the delivery recorder's exclusions (off unless the production crawl runs, outside a request, a request that is ours), no payment/buyer/settlement field; /api/reputation cache header, capped rows, refusals and hostile values, ?seller= and the seller card (boots a server on a seeded index)
t node scripts/test-seller-reputation.js
# Seller reputation free summary and paid detail: the summary carries a verdict and a word per metric and no count; the seller-reputation tool answers the scores, samples, latency buckets, history and route rows, wallet-only, and 402s unpaid while /api/reputation stays free (boots a paid-mode server on a stub facilitator)
t node scripts/test-seller-reputation-paid.js
# A seller reads its own reputation detail free once its origin serves the digest of the secret it presents (/.well-known/agent402-owner, read like the succession markers): an owner of one seller is no owner of another, unproven callers get 403 and the paid route, no unindexed host is read (offline, stub fetch)
t node scripts/test-seller-owner-proof.js
# Seller free preview link (SELLER_FREE_PREVIEW, off by default): an https address on exactly the listing's host, checked through the guarded fetcher (200, no payment request, time and size bounds, no redirect, no private address), hidden when a later check fails, owner proof on every change, a re-check that never undoes the owner's change, nothing accepted, shown, checked or mentioned while off, a route ranking that is byte-identical with and without a stored link, and a register call end to end (boots three servers)
t node scripts/test-seller-free-preview.js
# Reputation output and copy state measurements, never a judgment word (offline)
t node scripts/test-reputation-wording.js
# The listing screen's necessary-word hints answer exactly as the unhinted reading (implication per pattern on a generated corpus, agreement on the honest fixture; offline)
t node scripts/test-listing-screen-hints.js
# The listing screen's one-pass digit reading answers exactly as the per-word replace (generated and red-team corpora; offline)
t node scripts/test-listing-fold-leet.js
# Well-known store (operator-published domain-verification docs; traversal impossible, reserved names refused, no shadowing of /.well-known/x402 — offline)
t node scripts/test-well-known-store.js
# Official packages and endpoints: the list equals the repository's published packages, /company, /.well-known/x402 and README carry it; the MCP Registry proof route follows its setting (boots free-mode)
t node scripts/test-official-surfaces.js
# /api/reliability envelope (guarantees claim+verify pairing — every listing portal reads this)
t node scripts/test-reliability-envelope.js
# PostHog analytics proxy abuse controls (R-17 — method allowlist + per-IP cap before the upstream call — spawns child)
t node scripts/test-posthog-proxy.js
t node scripts/test-page-views.js
# Leaderboard scan memory bound (300k synthetic transfers folded in batches; proves the 7d-OOM fix)
t node scripts/test-leaderboard-memory.js
# Conversion tools (~970 endpoints, exact + round-trip)
t node scripts/test-convert.js
t node scripts/test-json-canonical.js
# PostHog LLM analytics and error tracking: each event carries only its allowlisted fields and no prompt, answer, body, header value, payer address or secret; sampling, hourly ceilings, the fingerprint window and the bounded queue hold; off switches and an absent key send nothing (offline)
t node scripts/test-posthog-observability.js
# render-film --out: absolute paths are used as given, relative ones read from the repository root (offline)
t node scripts/test-render-film-out.js
# Wallet sign-in (EIP-4361): nonce replay, cross-domain message, wrong URI, wrong chain, expired message and token, altered and foreign tokens, sign-out; a signed payer wins and a different session wallet is refused; off mounts nothing (two FREE_MODE boots)
t node scripts/test-wallet-sign-in.js
# Web Bot Auth verification: the RFC 9421 Ed25519 example, draft-shaped signatures and each refusal, bounded directory fetches, never refusing a request; every switch off and on answers pricing, openapi, llms.txt and the identity-bound 402s byte for byte alike (two paid boots, stub facilitator)
t node scripts/test-web-bot-auth.js
# Visa CLI Trusted Agent Protocol signatures: a label only (pinned registry, profiles and windows, Content-Digest over the streamed body, single-use nonce, bounded registry reads; a verified request is answered as an unsigned one on a paid boot - offline)
t node scripts/test-visa-tap.js
# Configuration reference: every environment variable src/ reads has a purpose line; docs/configuration.md is current (offline)
t node scripts/test-config-reference.js
# No buyer-facing error (a thrown handler error, a JSON error body) names a setting src/ reads; a short allowed list for boot and operator text (offline)
t node scripts/test-buyer-error-env-names.js
# Debug and test switches are never honored on a production boot (src/test-seams.js; offline)
t node scripts/test-debug-off-in-production.js
# Every declared package is imported (offline)
t node scripts/test-unused-deps.js
# CycloneDX SBOM from package-lock.json: deterministic, no network (offline)
t node scripts/test-sbom.js
# Data-room metrics read only the public surfaces (stub, then a FREE_MODE boot on port 0)
t node scripts/test-data-room-metrics.js
