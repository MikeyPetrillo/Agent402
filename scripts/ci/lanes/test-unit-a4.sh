# Test list for the test-unit-a4 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-a4 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (42 scripts, one process each)
# CLAUDE.md's repository map: every src path or glob it names exists, and every Lightning wire module (the rail, L402, x402 lnbtc, MPP lightning) is named there, pointing to the payments rules (offline)
t node scripts/test-claude-md-map.js
# Offsite backup (stub S3: consistent sqlite snapshots, cache excluded, budget holds visibly, bill guard refuses over-cap, no backup deleted (the lifecycle rule keeps the period), the manifest last, the delete probe; offline)
t node scripts/test-backup.js
# backup-restore.js gives back every object shape the nightly run writes (offline)
t node scripts/test-backup-restore.js
# The backup vault job copies complete nights only reading the backup bucket, never deletes or rewrites a night, refuses a tampered manifest or schema object; the server's unproven word on each vault fault, ok on a current one (offline, stub buckets on port 0)
t node scripts/test-backup-vault.js
t node scripts/test-dataset-snapshot.js
t node scripts/test-dataset-health.js
t node scripts/test-price-parse.js
t node scripts/test-receipts.js
# The receipt-verify tool and the free receipt check give one verdict: a minted receipt verifies, a tampered field, an unpublished key id and a changed answer or request fail with the reason, oversized or malformed fields are refused naming the field, and receipt queries find it first (boots a free-mode server - offline)
t node scripts/test-receipt-verify-tool.js
# The offline receipt verifier package (receipt-verify/) and the server give one verdict over a corpus (tampered payload and signature, unknown key id, a retired key inside and after its window, another answer or request); a route-and-execute purchase receipt verifies; the CLI checks a pinned file offline; after a rotation POST /api/receipts/verify still verifies the retired key id (boots a free-mode server)
t node scripts/test-receipt-verify-package.js
# The package's own standalone checks (no repo imports, no network)
t node receipt-verify/test.js
# The receipt log: the tree's known roots on the server, the verifier package and the client package, every wrong proof refused, one root a day however many builders, a sealed day never gains a leaf, a store that does not answer seals nothing, nothing public names a payer or another receipt, one root transaction a day across restarts and replicas under its caps (stub chain, nothing sent), and the offline tool with no request to the server (offline)
t node scripts/test-receipt-log.js
t node scripts/test-receipt-log-hardening.js
# The router's chain join reads further down the merchant ranking the published top twelve come from (SOR_CHAIN_JOIN_MERCHANTS, default 500, one query), never serializes those rows with the public snapshot, and credits a lower-ranked seller only by the same rules: its own payTo, enough distinct payers, no shared payTo (offline)
t node scripts/test-chain-join-wider.js
# The audit report: the paying wallet's rows on every rail and nobody else's, kept receipts that verify, a summary receipt over the report and the CSV that fails on tamper, caps and cursors, receipts kept on a final 200 only and swept (offline)
t node scripts/test-audit-report.js
t node scripts/test-feedback-kit.js
TARGET_URL=http://127.0.0.1:3000 t node scripts/test-chain-namespace.js
t node scripts/test-standing-band.js
t node scripts/test-wish-reports.js
t node scripts/test-x402-spend-controls.js
t node scripts/test-x402-boot-init.js
# The vendor's per-route bazaar check runs after boot in short slices, never as one boot-time loop.
t node scripts/test-bazaar-route-check.js
# The strict sweep reports a listed keyless upstream's 5xx refusal; our own 5xx still fails.
t node scripts/test-sweep-upstream-refusal.js
# A Solana intel read that outlives its deadline answers a 503 naming the upstream and the step on the real route, inside the handler budget (stubbed upstreams).
t node scripts/test-solana-intel-deadline.js
# Every kit that reads an upstream: a stalled read ends at its cap, composed with the handler budget, as the shared 503 class naming the upstream and the step (stubbed fetch, short budget).
t node scripts/test-upstream-deadline.js
# Whose failure an error names: our own 500, limit, budget, key or allowance is ours; a caller URL that did not answer is told to check it or retry; a router leg our clamp cut is
t node scripts/test-error-attribution.js
t node scripts/test-solana-kit-deps.js
t node scripts/test-workflow-client-pins.js
# Lightning, MPP method: whole-sat challenge under our HMAC, one preimage sent twice gives one 200, an expired invoice's proof is spent and owed, a short quote is refused unspent, a 500 after the charge is owed with the not-charged sentence dropped, the withhold list (identity-bound, outside seller, lasting effect, long-running, /ref, under the floor), the sale record's country, no preimage in any log (offline)
t node scripts/test-mpp-lightning.js
# Lightning parts: BOLT11 spec vectors and refusals, the BTC/USD rate (median, spread, staleness, step, ceil), the switch (names only, test wallet refused in production), the wallet adapter, refund claims and sends, the refund run's family, the canary leg, the read-back of unspent invoices (offline)
t node scripts/test-lightning-units.js
# The paid canary's MPP session leg: skips with no session challenge or no key, pages and signs nothing on a wrong recipient, escrow, chain or a call or deposit over its caps, pays two calls on one channel with an exact statement and a close, pages on an accepted voucher answered 402 or 5xx (offline stubs)
t node scripts/test-canary-session-leg.js
# Lightning on a booted paid server: absent from every surface when off; when on, offered on own tools only (not my-usage, not route-execute), paid once, a failed run owed, the buyer's claim and the operator send (offline, test wallet)
t node scripts/test-lightning-surfaces.js
# No published payment offer is zero or empty on a paid route: every x-payment-info price and offer in /openapi.json (Lightning as amount null with the dollar price in amountUsd), each /api/pricing row, any offer in the machine documents and the connector, and every 402 accept and MPP challenge, with the MPP methods each 402 offers equal to its x-payment-info list; each Lightning invoice is the published dollar price at the rate (booted, every MPP method on, test wallet, offline)
t node scripts/test-published-offer-amounts.js
# Lightning phase 2: the x402 lnbtc scheme's own vectors and error strings, our L402 macaroons, and both on a booted mainnet server beside the MPP method (one invoice, L402 first, MPP clients still parse every challenge, each proof served once) (offline, test wallet)
t node scripts/test-lightning-phase2.js
# A thrown refusal's charged field follows the rail: false where the payment settles after the run, true and owed for a Tempo push or Lightning payment final before it (writer per rail; Lightning booted on every wire; Tempo push through the real gate and refund ledger) (offline, test wallet)
t node scripts/test-charged-by-rail.js
# What a buyer reads about Lightning: absent from /how-to-pay, /llms-full.txt and the /docs landing with every wire off; with each wire on, its row, client and offerProof follow its switch, and the printed clients and refund claim run as printed against a booted server (offline, test wallet)
t node scripts/test-lightning-pay-copy.js
# Lightning beside the other ways to pay: the homepage, /pricing and /api/rails name it only while a wire is on, with the wires, the floor read from the setting, the shared paid-before-the-run note and /docs/Lightning; rails and its counts unchanged; with every wire off each page is the on render less its Lightning fragments, byte for byte (offline, test wallet)
t node scripts/test-lightning-listed.js
# /lightning, paying in bitcoin over Lightning: answers as an unknown path and is left out of the sitemap, /llms-full.txt and /start with every wire off; with the wires on it is served with the home page's paid-before-the-run sentence, every dollar figure the floor or the catalog price, the route kinds it is not offered on in words, a client per wire, and listed in the sitemap, /llms-full.txt and /start (offline, test wallet, port 0)
t node scripts/test-lightning-page.js
# /lightning's not-offered list is the rail's own reasons, one sentence each and none extra (offline)
t node scripts/test-lightning-not-offered.js
# Lightning is bitcoin: every page in the sitemap, agent surface (llms, openapi, discovery, rails, conformance, the connector) and markdown file that names Lightning names bitcoin, beside its first mention on a page; JSON only has to name it (offline, test wallet, port 0)
t node scripts/test-lightning-names-bitcoin.js
# Lightning wallet service (services/lightning-wallet): unsigned, forged, tampered, stale and replayed requests refused 401 before the wallet, answers signed to their request (a changed or replayed answer is not read), bounded JSON bodies, no CORS, send ceilings, the entry never prints the seed or secret; driven by the main server's own client (offline, port 0)
t node services/lightning-wallet/test.js
# The wallet SDK and seed live in the wallet service only: no SDK in the root manifest or lockfile, none named under src/, the main image's context leaves the service out, the service pins the SDK exactly and builds from its lockfile (offline)
t node scripts/test-lightning-wallet-isolation.js

# @step 2: Offline suites (132 scripts, one process each)
# images-fast kit (offline)
t node scripts/test-images-fast-kit.js
# Cheaper retry for regenerated clips: reused, other-payer, expired, other-prompt and forged tokens quoted list; the valid token's control; settle claims once (offline)
t node scripts/test-cheaper-retry.js
# Image to video: inputs, SSRF and pixel-bomb refusals, filter 422, parked resend (offline); video lengths, sound, shapes, quotes and failover (offline)
t node scripts/test-image-animate.js
t node scripts/test-video-options.js
t node scripts/test-clip-lite.js
# Picture input (https URL through the guard, MCP blocks, pixel-bomb and decompression caps) and the image edit route that reads it (offline)
t node scripts/test-picture-input.js
# Index openapi-fallback crawl tests (payment-signal gate, Bazaar merge, ranking — offline)
t node scripts/test-openapi-fallback.js
# Bounded response schemas from examples (clean-room behavior test, offline)
t node scripts/test-cleanroom-response-schema.js
# Producer/consumer shape contract (no consumer reads a field nothing emits)
t node scripts/test-producer-shapes.js
# Human checkout (no free report, generate-once, auto-refund)
t node scripts/test-human-checkout.js
# Owed card refunds are listed from the records, not only the issues index written after them (offline, file backend)
t node scripts/test-human-checkout-owed-records.js
# OpenAI Responses wire on the five tiers (validation, server-tool refusal, store:false, reasoning defaults, nested usage scrub - offline)
t node scripts/test-llm-responses.js
# Server tools (pinned engines, buyer cannot widen the cap, loop priced into the margin - offline)
t node scripts/test-server-tools.js
# Algorand external router (chain-matched settlement, accept pinning, catalog ranking, AVM buyer gating — offline)
t node scripts/test-algorand-router.js
# Algorand payTo binding: every candidate is paid only at the address its proof was counted at; no address, not dispatched (offline)
t node scripts/test-algorand-payto-proof.js
# Algorand seller catalog after a deploy: paging to the listing total under a page cap, background build limit, boot warm-up, cold catalog answers 503 uncharged within the payment budget (offline, stubbed facilitator)
t node scripts/test-algorand-catalog-warm.js
# Solana external routing: accept pinning (devnet never matches), env gate, pay-time proven-seller gate fails closed, offline e2e signed buy vs stub seller + stub RPC
t node scripts/test-solana-router.js
# PayAI Solana listing sweep: the diff between the routes sold on Solana and the registry's rows, from fixtures (offline)
t node scripts/test-registry-solana-sweep.js
# Listing coverage per registry and chain from fixtures; the PayAI pass's selection, cap and preflight (offline)
t node scripts/test-listing-coverage.js
t node scripts/test-registry-listing-pass.js
# The listing pass's purposeful inputs validate against each route's published input schema (booted FREE_MODE, offline)
t node scripts/test-listing-inputs.js
# Multipart routes publish multipart/form-data on /openapi.json
t node scripts/test-multipart-openapi.js
# Per-request facilitator preference: honored only with the operator token, the 402 byte-identical otherwise, verify and settle at the named facilitator (booted, two stub
t node scripts/test-settle-preference.js
# Second Solana facilitator: quote share, stable quotes, settle routed by the transaction fee payer, no cross-facilitator fallback, boot check, unset byte-identical (booted, three stubs)
t node scripts/test-svm-facilitator-split.js
# Tool resolver (/api/find ranking, guards)
t node scripts/test-find.js
# /api/find synonym table: every rule names a catalog word and ranks its tool (offline)
t node scripts/test-find-synonyms.js
# /api/find: plain task wordings for the tools agents buy most find their tool in the first three rows; neighbors and misses hold (booted, free mode)
t node scripts/test-find-task-phrasings.js
# Sibling tools take each other's field name for the same content (csv/text, json/data, name/host): equal answers both ways, the schema's name wins, a missing field stays a 400 (offline)
t node scripts/test-input-field-aliases.js
# /api/find scope: a part of the task not offered is set aside and named, real words are not "corrected", website queries rank chain and API-spec tools last (booted, offline)
t node scripts/test-find-scope.js
# catalog.search row text: whole sentences, never cut mid-word, and covers for multi-check tools and skill packs (offline, then booted)
t node scripts/test-search-summary.js
# The outside-seller read behind a part not offered: none while the index is not ready, one in flight per need (booted twice, offline)
t node scripts/test-find-scope-wish-reads.js
# The search's meaning leg: the vector file and phrase table, wrong first answers that must stay fixed on all four search surfaces, honest no-match, words alone without the file (booted, offline)
t node scripts/test-find-meaning.js
# Reader searches find the article extractor through its aliases, on the real catalog (booted free-mode server)
t node scripts/test-find-reader-aliases.js
# Discovery gate: every compute under a deadline, slot released, self-healing in-flight count, perf fields (booted, offline)
t node scripts/test-discovery-deadline.js
# Search refusals: counted by route, rule and keyed client digest, capped with exact totals, kept 8 days, operator route, 429 fields (booted, offline)
t node scripts/test-discovery-refusals.js
# Router worker pool: worker answers equal in-thread, /health stays fast under a burst, crash and deadline recovery, refresh reaches the worker (offline, boots a server from the fixture)
t node scripts/test-router-worker.js
t node scripts/test-router-worker-prod-boot.js
# Router worker warm-up: a worker runs one query of its own before it takes any; a warm-up past its bound stops holding readiness; a hung one is replaced (offline)
t node scripts/test-router-warmup.js
t node scripts/test-route-index-compaction.js
# Route index retention: replaced entries collected after unchanged cycles, broken statics heal, partly kept lists build their own service key, a bounded row compare per store (offline, a child with --expose-gc)
t node scripts/test-route-index-retention.js
t node scripts/test-health-router-warming.js
t node scripts/test-plan-sketch.js
# Report synthesis: a length stop is retried once, then trimmed to a complete block and marked (offline)
t node scripts/test-report-synthesis.js
# Report deadline: one deadline per report run (run seconds or the payment window, less the settle margin); no call starts without a useful step, the length re-run is skipped when short (offline, stubbed upstream)
t node scripts/test-report-deadline.js
# Report synthesis model: the newer model only with its own cost row, else the prior one; every kit reads the one decision (offline)
t node scripts/test-report-synth-model.js
# Images route: a link that joins the walk only with its own cost row; every image call names response_format (offline)
t node scripts/test-images-row-gated-link.js
# Live speech list: bounded read, fail-open to the voice tables; the speech routes leave out a link it rules out (offline)
t node scripts/test-speech-live-voices.js
# boundedSchema: a 402's discovery input schema trimmed to a byte budget, descriptions first (offline)
t node scripts/test-bounded-schema.js
# MTA-STS policy text is well-formed for any configuration (offline)
t node scripts/test-mta-sts.js
# Unicode-aware query tokenization shared by /api/route, /api/find and the index search: CJK bigrams, short-Latin whole-token rule kept (offline)
t node scripts/test-query-terms.js
# Revenue ledger unit tests (all-time external accounting, idempotent rescans, CI self-gate)
t node scripts/test-revenue-ledger.js
t node scripts/test-revenue-count.js
# Every getLogs reader narrows on each result-cap wording a node has sent
t node scripts/test-logs-cap-wording.js
t node scripts/test-block-clock.js
# Base block time across Denim (2 s to 200 ms): windows stay the same wall-clock length (offline)
t node scripts/test-chain-block-time.js
t node scripts/test-facilitator-credit-watch.js
# Heartbeat security advisory triage check: script vs a stub GitHub API, and the step's shell with gh stubbed (offline)
t node scripts/test-advisory-triage.js
# Heartbeat dependency alert age check: open critical/high alerts past the limit page, acked ids and numbers do not, cursor pages and the shared Link reader, unreadable never a pass, the step's shell with gh stubbed (offline)
t node scripts/test-dependabot-alert-check.js
# The heartbeat's holiday source sponsorship read: active, not active and unreadable, the token never echoed, the workflow step wired (offline)
t node scripts/test-holiday-sponsorship-check.js
# Heartbeat 7-day MPP reconciliation window step, run with curl/gh stubbed (offline)
t node scripts/test-heartbeat-mpp-window.js
t node scripts/test-revenue-fresh-recent.js
t node scripts/test-chain-page-own-settle.js
t node scripts/test-revenue-cold.js
# The live rail scan runs once per period across containers (lease + shared snapshot, adopted at boot); cadences default to 4 hours and the copy says so (injected scan/store/lease - offline)
t node scripts/test-revenue-shared-scan.js
# The paged Tempo read equals the one-query read it replaced: same rows once each, same sum, (ts, id) order, with ties across page boundaries (offline)
t node scripts/test-tempo-paging-oracle.js
# Facilitator keys by host: the listed host gets x-api-key on verify, settle and /supported (Robinhood list, Solana listed facilitator, gas and health probes, referral settler); an unlisted host in the same fallback chain and every lookalike host get nothing; unset sends byte-identical requests; malformed entries warn by position; the key is in no log line or served answer (paid-mode boot vs stub facilitators - offline)
t node scripts/test-facilitator-host-keys.js
# Settle-fallback chain (Solvador first on its advertised networks -> PayAI -> Solvador last resort; double-settle gate between fallbacks - offline)
t node scripts/test-settle-fallback.js
# A settle chain a fallback ends unconfirmed: 402 settlement-unconfirmed with no offer, the authorization booked (per-payer bound journaled), never counted against the wallet, the same payment answered again with no run (paid-mode boot vs stub facilitators - offline)
t node scripts/test-settle-fallback-unconfirmed.js
# Per-network settle deadlines: Base's 30 s settle that succeeds is served (cap 60 s); a landed transfer read on chain is served before the facilitator answers; a 30 s Celo settle is cut at its cap, booked and owed once, and on file stores its resend keeps the 402; a slow primary switches to the fallback and recovers (paid-mode boot vs stub facilitators and chain - offline)
t node scripts/test-settle-deadlines.js
# A listed Robinhood settle fallback is tried only after its /supported confirms eip155:4663 (paid-mode boot vs stub facilitators - offline)
t node scripts/test-rh-fallback-confirm.js
# Robinhood boot order: the first listed facilitator whose /supported confirms eip155:4663 settles first; a 200 refusal in words with no verdict goes to the next listed, a verdict
t node scripts/test-rh-boot-primary.js
# Ink (eip155:57073) rail, graduated into RAILS: unconfigured without INK_FACILITATOR_URL (paywall intact); enabled, the 402 offers native USDC with the "USDC" v2 domain at the
t node scripts/test-ink-rail.js
# BNB Chain (eip155:56, 18-decimal tokens, BNB_RAIL): every base-unit conversion right at 18 decimals; off, named nowhere; on, PayAI alone settles one exact accept (offline + paid boots vs stubs)
t node scripts/test-bnb-rail.js
# Self-hosting, data directory: a checkout keeps its file stores in its own data/ (0700), a container and AGENT402_DATA_DIR as before; state left in the shared temp directory is named at boot, never adopted silently (offline + one boot)
t node scripts/test-data-root.js
# Self-hosting, payment rails: one boot summary lists every rail on or off with the setting that turns it on (names only); /api/rails lists the off ones, the setting on the operator view only (offline + paid boot vs stubs)
t node scripts/test-rail-summary.js
# Self-hosting, tools that need a key or a program: logged at boot, marked on /api/find, a search tool with no key answers a free 503 ahead of the paywall; the switched tool table against a real boot (offline + paid boots vs stubs)
t node scripts/test-tool-requirements.js
# Self-hosting, generated files: .env.example, the rails table and the tools tables are what scripts/gen-self-host-docs.js writes; the starter file's order and form; the pages' loading steps (offline)
t node scripts/test-self-host-docs.js
# Self-hosting, who runs the server: a server run by someone else names its own operator (or "run by its operator"), its own wallet and contacts on every public surface, shows a short notice in place of the hosted legal pages, and makes no hosted-only claim (offline + two paid boots vs stubs)
t node scripts/test-operator-identity.js
t node scripts/test-own-copy.js
# Self-hosting, own prices and off switches: TOOL_OVERRIDES_FILE/_JSON reprice a tool on every surface and the 402, a disabled tool answers 404 and leaves discovery, a bad entry stops the boot with one line and no stack trace (offline + paid boots vs stubs)
t node scripts/test-tool-overrides.js
# The hosted service renders as before: booted with the hosted origin and no new variable, each listed page and file is byte for byte the committed snapshot (one paid boot vs stubs)
t node scripts/test-hosted-render-unchanged.js
# Self-hosting, quick start: the wiki's own commands boot a free-mode server from a copy of .env.example and its two checks answer (one boot)
t node scripts/test-self-host-quickstart.js
# Ink graduated: in RAILS right after Arc, /ink serves with the payTo's explorer link, and every surface (nav, strip, chain list, llms.txt, openapi, manifest, pricing, sitemap)
t node scripts/test-ink-graduation.js
# Every 402 fits with Ink graduated: worst routes project at or under 15,484 total header bytes; a 402 exposes exactly the listed headers it carries; the MPP evm challenge
t node scripts/test-challenge-fit.js
# Real HTTP clients (aiohttp, httpx, requests, undici, Go) read the full-rail 402 at their defaults; compact 402 lines <= 8,190; 16,200 head read (paid boot vs stubs)
t node scripts/test-402-real-clients.js
# The first unpaid 402 after boot is within 1.5 s of the run's baseline; a facilitator silent at boot is not waited on unless it is first on an offered pair (paid boots vs stubs)
t node scripts/test-first-402-latency.js
# Robinhood refusals in words: no-verdict passes to the next listed before our relayer and is read on chain when none settles; buyer verdicts retried nowhere; 5xx and other networks
t node scripts/test-rh-prose-refusal.js
# A settle failure that names a transaction is booked and read from the chain
t node scripts/test-late-settlements.js
# A pending settle answer naming a tx is read on chain first
t node scripts/test-pending-settle.js
# Our own Robinhood settler: our sales only, verify refusals, one nonce per relayer across replicas, a never-mined send stops the chain, listed facilitators first, gas check,
t node scripts/test-own-relayer.js
# CASHCAT on Robinhood Chain (off by default): amount math from the chain's pools, no quote means no CASHCAT accept (USDG stays), boot refuses a missing Permit2 proxy, our relayer submits only the proxy settle for the exact sale, list-price booking, no surface names it while off
t node scripts/test-cashcat-accept.js
# CASHCAT on a paid boot (stub chain): the accept last, surfaces name it only while on, a Permit2 payload signed by a random key with the installed client settles through our relayer with the exact proxy calldata, the sale books USD with token columns, a lost receipt is booked for the late read
t node scripts/test-cashcat-paid.js
# The paid canary's CASHCAT leg (stub service and chain, random key): skips when not offered or the burner is short, one bounded approve to Permit2 only when the allowance is short, a Permit2 payment under the right domain and amount, refused above the cap, failures graded like the USDG leg
t node scripts/test-canary-cashcat.js
# CASHCAT parity with the stablecoin rails: the payer screen first, cover on balance and Permit2 allowance, receipts name the token, Permit2 fields checked with no read, the cashcatQuote word and its paging, the /status CASHCAT rail row while on, Permit2-only approval copy
t node scripts/test-cashcat-parity.js
# Our own Ink settler (INK_RELAYER_KEY): listed facilitators first, ours last and only after a refusal that moved nothing; minimum, payer screen, compliance finality, gas row, own key
t node scripts/test-ink-relayer.js
t node scripts/test-settle-compliance.js
# Referral copies of paid routes (/ref/<slug>): the 402 shape, amount parity with the direct route, one run per authorization, handler-first settlement on a signed facilitator request, net booking (local stub facilitator, keys made in the test).
t node scripts/test-referral-gate.js
# Every eligible published slug's /ref 402 carries the catalog description and the public route's extensions.bazaar block, no pointer home, inside the challenge budget (paid boot, offline).
t node scripts/test-referral-listing-parity.js
# /ref split legs per proven sale: stored shape, yearly totals per recipient, one row per payment (offline)
t node scripts/test-referral-legs.js
# The AWS Marketplace front door (/aws/<slug>): one aws:base offer, our own test buy booked internal by its own-buy key and the header never echoed, a signed quote that an altered price breaks, one sale per payment id, replayed or expired tokens refused unbooked, off answers as an unknown path, direct 402s byte-identical (stub payment-service keys, keys made in the test).
t node scripts/test-aws-marketplace-gate.js
# The AWS Marketplace listing's own surfaces: the 73 default tools served, /aws/start links nowhere past the listing and lists each tool at its catalog price, /aws/openapi.json lists exactly the served tools with examples that validate, no /aws description names a tool or path outside the served set, /terms names AWS purchases (keys made in the test).
t node scripts/test-aws-start-page.js
# Where the site names the AWS Marketplace listing (AWS_MARKETPLACE_LISTING_URL): only an https listing address on aws.amazon.com is taken; with the gate on and the listing named, /aws/start is indexed, canonical, in the sitemaps and links the listing, and every pay surface links it; unset, or the gate off, no surface names it (three paid boots, keys made in the test).
t node scripts/test-aws-presence.js
# Every address this server publishes (sitemap, llms files, OpenAPI GET paths, /.well-known documents and what they name, the AWS endpoint and its listing, referral copies, /mcp, the seed pages' links) answers as documented when opened as a browser or an agent would, on a paid boot with every gate on (stub keys); a browser opening /mcp lands on the connector page; the reader fails on a stub that breaks four (offline).
t node scripts/test-published-addresses.js
# The daily AWS listing check (unpaid): passes on a paid boot with the gate on its listed tools, fails on a stub with a bad quote signature, a missing tool, two offers, another network or issuer, or /aws answering a browser 405; paced against production (offline).
t node scripts/test-aws-listing-check.js
# Resale clearance: /ref and /aws sell only tools whose upstream terms are cleared (marked beside the handler) or that reach no upstream and serve no outside facts (offline)
t node scripts/test-resale-clearance.js
# Chain RPC terms: no code default names an endpoint whose terms bar commercial use, and each settlement chain keeps its permitted lanes (offline)
t node scripts/test-rpc-host-terms.js
# The referral book's sweep: refused share and spread, dropped records read in turn and given up only on answered reads, charged reads inside the chain budget, one sweep at a time, a failed batch written again change by change (offline).
t node scripts/test-referral-book-sweep.js
# A run's ceiling: every tool marked endsAtCeiling ends its upstream work at it, starts none after it, and never answers from a cut read
t node scripts/test-run-ceiling.js
# Robinhood settle order follows the listed facilitator's relayer gas: dry -> our relayer first, funded -> facilitator first, unread never moves it (offline)
t node scripts/test-robinhood-order.js
# robinhoodSettler: relayer once our relayer has settled first past ROBINHOOD_RELAYER_FIRST_ALERT_HOURS, ok shorter or after the facilitator is first again, off disabled; the stored
t node scripts/test-robinhood-settler.js
# subscriptionRenewals: gateway-status carries the engine's word (full only for the operator, off without an engine); heartbeat and Worker page on unconfirmed, close on ok / off (offline)
t node scripts/test-subscription-renewals.js
# Robinhood outage: an ambiguous facilitator failure is read on chain (used with our transfer -> served once; unused -> our relayer; read failure -> 402 and the authorization booked
t node scripts/test-rh-outage.js
# Arc rail via Circle's facilitator: Arc-only /supported, reduced errors (no key or upstream body anywhere), cross-chain refusal, fail-closed boot (offline stubs)
t node scripts/test-arc-rail.js
# The issuer's facilitator as the last Base/Polygon settle fallback
t node scripts/test-circle-evm-fallback.js
# Render actual-byte budget (F03 — chunked/streamed/headerless/WebSocket bytes counted via CDP, cap not bypassable — offline)
t node scripts/test-render-bytebudget.js
# render's no-browser read: the served-HTML verdict and the browser fallback (offline stubs)
t node scripts/test-render-static.js
# Tempo chain-truth confirm (relay says failed but the credential's tx settled -> serve the buyer; pinned on the real incident tx — offline)
t node scripts/test-tempo-confirm.js
# Durable Tempo late-landing watches: failed reads kept, a day of failures dropped with an error, bounded list, in-process removal only once answered (offline)
t node scripts/test-tempo-late-watches.js
# Leaderboard RPC failures never carry the Alchemy key (host-only naming + redaction on the public lastError path — offline)
t node scripts/test-leaderboard-redaction.js
t node scripts/test-leaderboard-price-match.js
t node scripts/test-price-known.js
# Every reader of a crawled row's price reads labels, numbers and objects through src/price-usd.js (offline, real row shapes)
t node scripts/test-price-label-readers.js
# /api/revenue error strings never carry the Alchemy key, and the transaction surfaces keep their scraping bound (offline + source pins)
t node scripts/test-revenue-redaction.js
# The public source link is read from one constant, so moving the repo off a personal account stays a one-line change (offline)
t node scripts/test-repo-link.js
# Surface copy gate (every package, README, wiki page, connector string and machine surface names Agentic Finance + both wires - offline)
t node scripts/test-surface-copy.js
# The lead sentence and category line (src/positioning.js) on the home hero, llms.txt, both MCP connectors, the READMEs and package descriptions (offline)
t node scripts/test-positioning.js
# Leaderboard SEO/discovery surfaces (robots, sitemap, llms.txt, manifest, landing JSON-LD)
t node scripts/test-leaderboard-surface.js
# filing watch kit (offline)
t node scripts/test-filing-watch-kit.js
# Persistent upstream meter (day buckets, caller split, restart survival — offline)
t node scripts/test-upstream-meter.js
# Base/Solana/Polygon/Arbitrum/Robinhood marketplace page tests (offline, fixture snapshot)
t node scripts/test-market-pages.js
# Leaderboard page tests (offline, fixture snapshot)
t node scripts/test-leaderboard-page.js
# MPP index self-serve registration + snapshot honesty tests (offline)
t node scripts/test-mpp-index.js

# @step 3: Offline suites (60 scripts, one process each)
# Ledger-backed rail transfers (empty ledger must fall back, never render zero)
t node scripts/test-ledger-recent.js
# The shared HTML escapers escape the single quote; leaderboard notes are escaped per note
t node scripts/test-escape-quotes.js
# Every browser script served from assets/ parses (a spliced line ran none of its page)
t node scripts/test-browser-scripts-parse.js
# The document CSP's form-action allows only this origin and mailto:, and every form in the tree submits inside it
t node scripts/test-csp-form-action.js
# The report page's image preview src comes only from an allowlisted image type and a plain base64 payload
t node scripts/test-report-view-image.js
# The STATUS_PROBE_TOKEN comment names every route that accepts it, and the value is read once
t node scripts/test-status-probe-token-scope.js
# /api/revenue publishes no payer address and no outside buyer's tx hash
t node scripts/test-revenue-no-payers.js
# Revenue by payment source: exact lines, AWS counted, no AWS row public, credits once
t node scripts/test-revenue-sources.js
t node scripts/test-aws-sales-record.js
# /api/revenue publishes no wallet balance; the operator view keeps them
t node scripts/test-revenue-no-balances.js
t node scripts/test-revenue-memo-chain.js
# Html-kit tests (html-select, html-table, html-strip, html-links, html-meta)
t node scripts/test-html-kit.js
# Bazaar quality ingestion (30d calls/payers on index sellers + /api/find external rows + ranking tiebreak - offline)
t node scripts/test-bazaar-quality.js
# A seller field that is not text (a number, object or array name, tags as a string) routes without throwing
t node scripts/test-seller-field-types.js
# A stored index of sellers with non-text fields boots and serves every seller page and API; entries are cleaned as the cache stores them
t node scripts/test-seller-field-types-serve.js
# A seller field that is an object (an x402 v2 resource object, an object name) never becomes "[object Object]" in a route or name; a malformed route is never stored or routed
t node scripts/test-seller-object-fields.js
# Seller price keys: every entry priced before the snake_case keys were read keeps its price; the keys only fill gaps (offline table)
t node scripts/test-seller-price-keys-differential.js
# A route's off-seller verdict is decided from its text and equals the parsed answer for every input
t node scripts/test-off-seller-route.js
# The index keeps at most INDEX_SELLER_TOOL_CAP tools per seller, described first, in one funnel
t node scripts/test-seller-tool-cap.js
# A throw inside a scheduled turn (the drain, a shadow rebuild) or inside one seller's listing is contained: the process stays up, the other sellers answer, the counts reach the
t node scripts/test-crash-containment.js
# A mutation control's copy of the tree is made in one place and holds every path a src/ module reads when imported (src, scripts, assets, package.json); no suite copies src/ by hand
t node scripts/test-module-tree-copy.js
# Seller crawlers start on a production boot only: a CI=true FREE_MODE boot attempts no crawl request in 20 s (live control with the switches on); no workflow or test forces a crawl without a stub
t node scripts/test-crawl-default-off.js
# Every setImmediate/setTimeout/setInterval callback in the index module and the server runs under contained() or is allowlisted with a reason
t node scripts/test-contained-turns-sites.js
# /api/route ordering: route-order.js pinned to the comparator, read by why.tiebreaks and the ranking sentence (offline)
t node scripts/test-route-order.js
# Revenue detector classification (real x402 buys vs funding/tests)
t node scripts/test-revenue-scan.js
# Revenue daily series (day bucketing, EVM block estimation, canary-vs-funding split — offline)
t node scripts/test-revenue-daily.js
# New-tool coverage lock (The 500 slugs swept by test-all; canary leg prices honest — offline)
t node scripts/test-canary-coverage.js
t node scripts/test-canary-refusal-classify.js
# Paid canary Tempo leg: a credential the public RPC refuses by HTTP status is retried on a longer ladder; any other error keeps its one retry, and a refusal that outlasts the ladder still fails the leg (offline)
t node scripts/test-canary-tempo-credential.js
# Every paid-canary leg's typed priceUsd equals the catalog's price for its route: kits, inline server.js entries and PACK_PRICES (offline)
t node scripts/test-canary-leg-prices.js
# An analytics library is loaded only by a named consent-gated loader on every surface we serve (main site, live page, any later service), and each loader gates on consent and Global Privacy Control (offline)
t node scripts/test-analytics-loaders.js
# No tracked file types a real home directory (macOS, Linux, Windows and the dashed project-folder form); placeholders only (offline)
t node scripts/test-no-home-paths.js
# Public text carries no doubled word and no sentence said twice in one markdown paragraph (offline)
t node scripts/test-garbled-copy.js
# No changelog entry (src/changelog.js, CHANGELOG.md and its archive) is dated after today in US Eastern time (offline)
t node scripts/test-changelog-dates-not-ahead.js
# Every paid curl example to a slow route on a page, doc or README is accepted by the route's own sync-window rule (offline)
t node scripts/test-page-curl-examples.js
# Every refuse-when-full capped map in src/, mcp/ and services/ is listed with how a full cap recovers (offline)
t node scripts/test-capped-maps.js
# No list of unknown length is spread into Math.max/min, push, unshift or String.fromCharCode/fromCodePoint; bounded sites listed with a reason (offline)
t node scripts/test-no-unbounded-spread.js
# Self-listing exclusion (crawled agent402.tools origin never appears as an "external" seller — offline)
t node scripts/test-self-listing-exclusion.js
# OCR crash containment (A402-10 malformed image returns clean error, no uncaughtException — tesseract worker)
t node scripts/test-ocr-crash.js
# OCR language workers stay under their cap, evicted ones are terminated, data is read only from the local directory
t node scripts/test-ocr-workers.js
# A private cache folder in a shared temp directory: the user's own, 0700, never a link or another user's folder (the OCR cache, offline)
t node scripts/test-private-cache-dir.js
# A color profile, text and further frames inside an image cost each decoder bounded memory and never get the image refused (offline)
t node scripts/test-image-metadata-bounds.js
# HEIC photos decode in their own thread under the tool caps; pixel bombs, damaged files, deadline and memory ceiling
t node scripts/test-image-heic.js
# HEIC_DECODE off (the default): HEIC photos answer 415 with no decoder loaded, no listing offers HEIC, image-exif still answers
t node scripts/test-heic-switch.js
# HEIC_DECODE on, a server that charges: no free path (proof of work, trial, free connector call, first-call allowance) decodes a HEIC photo; a paid call does
t node scripts/test-heic-free-paths.js
# A worker module imported outside a worker thread leaves its importer running with its console intact; check-bazaar.mjs walks every tool module to its verdict (offline)
t node scripts/test-worker-module-import.js
# Secretless worker isolation (F02/F04/F06 — worker auth/dispatch, client round-trip, secret-guard refuses to boot with a payment secret — offline)
t node scripts/test-worker-isolation.js
# Render-worker wake retries (connection refused / edge 502 while the worker starts are retried in the deadline; a worker answer is final - offline)
t node scripts/test-worker-wake-retry.js
# Published examples that a tool fetches name a page that exists (no path on a reserved example host - offline)
t node scripts/test-example-urls-fetchable.js
# RugCheck-backed tools pause on consecutive RugCheck outages: free 503 + Retry-After before any gate, fail open after the cool-down (offline)
t node scripts/test-rugcheck-pause.js
# MPP recurring subscriptions (tempo/subscription challenge shape, binding refuses forged/foreign/expired/underpriced before any settlement, period accounting, dunning, cancellation
t node scripts/test-mpp-subscriptions.js
# An MPP subscription's signing key is deleted when the subscription is canceled or ends
t node scripts/test-mpp-subscription-key-lifetime.js
# MPP subscription payers are screened before the first payment and before each renewal
t node scripts/test-mpp-subscription-screen.js
# A settled first subscription payment with no record of ours is booked owed or rebuilt, never lost (offline, real refund ledger)
t node scripts/test-mpp-subscription-activation-owed.js
# Subscription reuse refuses a credential signed by an original key Tempo retired (T14); an unreadable chain read refuses (offline, stub chain)
t node scripts/test-mpp-subscription-retired-key.js
# Subscription gas sponsor: a rolling 24 h count and fee ceiling refuses a sponsored send past it before the RPC (offline, stub RPC)
t node scripts/test-tempo-sponsor-ceiling.js
# Tempo gas sponsorship for per-call payments: decided per challenge, every limit yields the ordinary challenge, unproven senders declined, sends booked (offline, stub RPC)
t node scripts/test-tempo-gas-sponsorship.js
# Tempo gas sponsor fee token: the alarm and the reserve read the token the installed mppx makes the sponsor pay with (mppx resolveFeeToken against a stub chain, held equal case by case; offline)
t node scripts/test-tempo-sponsor-fee-token.js
# Tempo buyer: a minted credential must move exactly the capped quote to the checked recipient, refused before it is sent; our paying scripts sign tempo/charge under the per-call
t node scripts/test-tempo-credential-check.js
t node scripts/test-mpp-interop-reference-seller.js

# @step 4: Offline suites (78 scripts, one process each)
# MPP leaderboard (live-offer recipients via mppx codec, one batched Tempo getLogs per chunk, grouping/ranking/priming, split-on-error + stale-keeps-previous, page badges - offline)
t node scripts/test-mpp-leaderboard.js
# Agent-kit tests (token-count, text-chunk, json-validate, jsonl)
t node scripts/test-agent-kit.js
# Bestsellers catalog-demand tool (lenses, trend windows, organic score, window-query filters, wallet-only — offline)
t node scripts/test-bestsellers.js
# Nav chain roster (every live rail in dropdown + mobile menu — offline)
t node scripts/test-nav-chains.js
# External links in page bodies: every off-site link carries the arrow and rel=noopener, no on-site link the arrow (the shell's pass, through ledgerShell, and the rendered pages of a port-0 free-mode boot)
t node scripts/test-external-links.js
# The shell's tag readers (src/html-tags.js): each answers what the expression it stands for answers over short strings, and hostile pages (unclosed comments, quotes, tags, raw elements, anchors, a deep meta line) are marked in bounded time with the marks still made (offline)
t node scripts/test-html-tags.js
# Folded copies keep their indexes: a search in a lower-cased copy that slices the original goes through lowerSameLength (src/text-fold.js); U+0130 and other odd letters in a page read as a plain letter does, and a scan of the trees finds no other such search (offline)
t node scripts/test-case-fold-indexes.js
# Sell hub page tests (offline, fixture snapshot)
t node scripts/test-sell-page.js
# Seller glossary: every status word the API can give a seller has a meaning and an action; a word added to a legend or to the index source fails until it has one (offline)
t node scripts/test-seller-status-words.js
# Seller status page, the tool directory's filters, sort, paging and price labels, and the ad sale line (offline, boots a server over a made-up index)
t node scripts/test-seller-status-page.js
# What a listing brings its seller: what is counted and left out, what is stored, batching, restart, purchases, wallets, the words, who can read it (offline, boots a server over a made-up index)
t node scripts/test-listing-activity.js
# The request board: its three switches, fixed fields and screening, caps, expiry, who may post and answer, buying, offers, the record, the page (offline)
t node scripts/test-request-board.js
# The request board changes no ranking, routing or choice of seller: by imports and by result (offline)
t node scripts/test-request-board-no-ranking.js
# The request board through a booted server: off is a 404 everywhere, on serves the page, feed, nav, sitemap, llms.txt and connector tools (offline, boots two servers)
t node scripts/test-request-board-serve.js
# The request board against a caller that means harm: orders in a description or a path, the count, the caps, what a proof is bound to (offline)
t node scripts/test-request-board-hardening.js
# The request board beside the real router: its buying fields are the index's own rows, a pinned call is any router call, the store failing (offline, boots two servers over a made-up index)
t node scripts/test-request-board-router.js
# The request board reads one named tool of a seller, not its whole record, and builds its feed a slice a turn: the same bytes both ways, no turn over 50 ms on a 100,000-tool index (offline)
t node scripts/test-seller-tool-lookup.js
# The request board says the same on the hosted connector, the npm server and A2A; the operator's board place; /api/pricing follows the switches (booted, offline)
t node scripts/test-request-board-stdio.js
# Marketplace index page tests (offline, fixture snapshot)
t node scripts/test-marketplace-index-page.js
# Router alias-collapse tests (redirect aliases, subset guard, Sybil slots — offline)
t node scripts/test-router-alias.js
# OpenAPI fallback and Railway alias behavior (clean-room behavior test, offline)
t node scripts/test-cleanroom-openapi-alias.js
# Reliability claims (a published guarantee must survive being checked)
t node scripts/test-reliability-claims.js
# Four false absolutes (a claim must stay true as the service widens)
t node scripts/test-copy-absolutes.js
# Model retirement copy stays true on either side of its date: no "while it is served as itself", "ends on <date>" or "until <date>" near a model id in the wiki, docs, READMEs or src strings (offline, reads no clock)
t node scripts/test-retirement-copy.js
# No router recipe on a public page: no floor, unproven ceiling or daily cap figure, read from their source modules
t node scripts/test-router-recipe-copy.js
# Class guard, claims broader than the code: each registered public claim about charging, refunds, caps, receipts and limits checked against the code fact it states, and no new unscoped absolute or free paid route on a public surface (baseline only shrinks; offline)
t node scripts/test-claim-registry.js
# Upto settlement copy names the per-request fixed part the quote carries
t node scripts/test-upto-settle-copy.js
# The router and decide execute are described as buying from sellers and reselling (copy, tags, terms; offline)
t node scripts/test-resale-copy.js
t node scripts/test-mcp-dockerfiles.js
# Both images print npm's debug log when npm ci fails and keep its exit code (runs the install group under /bin/sh with a stub npm)
t node scripts/test-dockerfile-npm-log.js
# Every tracked Dockerfile's node base runs one Node patch, pinned by digest; the tollbooth image runs as node (offline)
t node scripts/test-dockerfile-node-patch.js
# Buyer packages price quotes from one known-asset table: copies identical, table matches the rails (offline)
t node scripts/test-known-assets.js
# Distrusted intermediate CA refusal: published hashes, every copy, live TLS legs (offline, port 0)
t node scripts/test-tls-distrust.js
# tls-cert's own lookup: a resolver that cannot answer is a retryable 503, a missing name the neutral 400 (stubbed resolver, offline)
t node scripts/test-tls-cert-lookup.js
# A cached repeat's "payment is not charged" copy names the Tempo transfer exception (offline)
t node scripts/test-cache-repeat-copy.js
t node scripts/test-legal-dates.js
# Third-party marks: /terms clause and footer link, owner notices, chain and integration titles, EDGAR notice (offline)
t node scripts/test-trademark-notices.js
# The legal entity's name: one spelling in src/legal-entity.js, no other casing in any tracked text file (offline)
t node scripts/test-legal-entity-name.js
# The terms reach the machine surfaces: openapi info, mirrored 402 bodies, MCP initialize instructions, the /x402-test sample (offline)
t node scripts/test-terms-links.js
# Legal, security, trust and machine copy state what the code does (backups, refunds, CSP, MPP chains, payer screens, kept receipts, receipt scope, audit refunds; offline)
t node scripts/test-legal-claims.js
# /privacy and /terms open with a summary of at most 150 words and a jump list whose every link lands on a section id (offline)
t node scripts/test-legal-summary.js
# /status and /revenue: at most 50 prose words above the first h2 and 700 in the body with detail closed (offline)
t node scripts/test-ops-page-words.js
# /trust and the /company contact block state only what the code runs (offline)
t node scripts/test-trust-page.js
# /listed prints only the listings its data file holds, each a plain link, with one no-endorsement line (offline)
t node scripts/test-listed-page.js
# The refund terms document follows each switch it reads and the refund run's own families (offline)
t node scripts/test-refund-terms-doc.js
# Sentences a review found contradicting the code, pinned to its constants
t node scripts/test-copy-truth.js
# FACILITATOR_PUBLIC_INDEX_CHAINS: the privacy paragraph and terms pointer appear only for the listed chains, with their exact wording (offline)
t node scripts/test-public-index-copy.js
t node scripts/test-wire-count-copy.js
t node scripts/test-chain-list-copy.js
# Package READMEs: no "no cap by default" against agent402-client's default ceiling, Amazon Bedrock naming, one OpenAI example model, agent402-mcp's default per-call and daily caps on every surface (offline)
t node scripts/test-package-readme-claims.js
# Meta-tool adapters: default per-call ceiling, opt-in daily limit, both before the payment fetch; proof-of-work difficulty bound and yielding search (offline stub)
t node scripts/test-meta-adapter-caps.js
# Catalog-listing adapters: the default set (three catalog tools and the connector's flagships, under 128), the fullCatalog opt-in, the generated catalog-tools.js copies and the catalog tools' runner (offline stub)
t node scripts/test-adapter-catalog-tools.js
# Framework adapters pay a wallet-only tool from a prepaid credits key: the creditsKey option, AGENT402_CREDITS_KEY, the caps, a malformed key never printed (offline stub)
t node scripts/test-adapter-credits-key.js
# One error family with stable codes in agent402-client and every adapter; an unfunded wallet holds nothing against the caps on the built-in host (paid boot on port 0, stub facilitator)
t node scripts/test-client-errors.js
# The client and adapters as a first user meets them: strict TypeScript samples, the README tool loops run as written against an unfunded wallet, require() and import(), the package table (offline)
t node scripts/test-package-usage.js
# Every published package's test script: the guarded form (runs in a checkout, skips with one line in an installed package), its files in the tree and in CI, its imports declared (offline)
t node scripts/test-package-test-scripts.js
# llms-install.md's tool list is the npm package's own tools/list (no key, credits key, wallet key), and its README's payment table matches what it signs (offline)
t node scripts/test-llms-install-tools.js
# Published packages ship TypeScript declarations: types conditions, strict nodenext consumers compile, runtime and declared exports agree, a misuse fails (offline, typescript)
t node scripts/test-package-types.js
# Package renames: each new name at its version, each earlier name's forwarding release exports the same names and warns once, no published name carries another party's mark, the publish job orders them (offline)
t node scripts/test-package-renames.js
# OpenClaw trust verdict: the reasons the real-install test accepts per install source (an archive install read origin-path from 2026.12.6), with controls that every other reason fails (offline)
t node scripts/test-openclaw-trust-verdict.js
# OpenClaw prompt rule: the real turn's prompt is over the routed auto tier's cap and within setup's primary threshold, never a fixed size, with controls that break each side (offline)
t node scripts/test-openclaw-prompt-verdict.js
# Coding-agent setup pages (/integrations/claude-code, codex-cli, aider, opencode): each page's config reaches the model provider's proxy on its wire, caps and port are the package's, listed in the index, sitemaps and llms.txt (offline)
t node scripts/test-coding-harness-pages.js
# The memory page and the Grok Build page: catalog prices, memory.js bounds, the audit retention /privacy reads, FREE_MODE identity, the connector entry its instructions publish, the pinned package, listed and dated (offline)
t node scripts/test-memory-cursor-pages.js
# Published packages against their registries: a repo version the registry lacks fails on main without its release tag or a publish run (warns elsewhere); every agent402-client floor is at the supported client (bounded reads; an unread registry is not measured)
t node scripts/test-package-registry-sync.js
t node scripts/test-pack-copy-retired.js
# No shipped text (page modules, wiki, listing copy, package READMEs, plugins) links a retired tool, pack or docs page; a retired doc is not a wiki page again (offline)
t node scripts/test-retired-hrefs.js
# Retired hosted tollbooth: no surface offers it; retired URLs 301, the intake 410s; the operator leads page is gone (boots a server)
t node scripts/test-tollbooth-cloud-retired.js
t node scripts/test-sitemap-superset.js
# Published SDK snippets never let the SDK send an environment credential to our host
t node scripts/test-sdk-snippet-credentials.js
t node scripts/test-plugin-manifests.js
# The Claude directory plugin connects only to /mcp/claude and lists what it serves
t node scripts/test-plugin-directory.js
# Docs that state a requirement match the engines that enforce it
t node scripts/test-doc-claims.js
# The cheap EVM token risk facts (no verdict; an unchecked fact is unknown)
t node scripts/test-token-safety.js
# Token tools state facts, never a judgment: the claim check, the withheld report, the copy guard
t node scripts/test-token-claims.js
# Token facts computed from chain reads, Sourcify and DEX pairs (each null path named)
t node scripts/test-token-facts.js
# No source whose terms bar commercial use is read, served or credited anywhere
t node scripts/test-barred-upstreams.js
# Index seller count is not instance-inflated (origins vs operators)
t node scripts/test-index-inflation.js
# Tollbooth dashboard runtime smoke (boots CLI, hits /__tollbooth + /__tollbooth/stats over HTTP)
t node scripts/test-tollbooth-runtime.js
