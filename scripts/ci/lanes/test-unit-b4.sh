# Test list for the test-unit-b4 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-b4 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (74 scripts, one process each)
# "Router Sybil resistance (M6 — Attack IV: per-seller diversity cap, metadata-injection listings dropped)"
t node scripts/test-router-sybil.js
# Data-kit tests (barcode-lookup, fx-rate, weather-forecast — live keyless APIs)
t node scripts/test-data-kit.js
# Holidays kit: public-holidays v4 contract, cache bounds, business-day math on published calendars, rails, exchanges (offline)
t node scripts/test-holidays-kit.js
# Earthquakes: a numeric minimum reads the right feed bucket, limit, total and truncated (offline)
t node scripts/test-earthquakes-input.js
# Dated rows: calendars that run out, paths that switch themselves off on a date, renewals; graded on both sides of each date (offline)
t node scripts/test-dated-rows.js
# One UTC day: a counted span is moved past a UTC midnight inside it, and starts at once otherwise (offline, fake clock)
t node scripts/test-one-utc-day.js
# Dependency holds: a version-range ignore starts after the installed line, no reason names another Node major, Socket accepts name held versions (offline)
t node scripts/test-dependency-holds.js
# Deploy job's Bazaar gate: validator runs graded per route, the step's own shell driven with canned runs (offline)
t node scripts/test-bazaar-gate.js
# id-validate, build-log-triage, json-repair vectors and bounds (offline)
t node scripts/test-validate-more-kit.js
# The sweeps' server answers examples naming its own /samples/ and /fixtures/ files from itself, never production (offline)
t node scripts/test-own-examples-preload.js
# A keyless upstream's 5xx is excused only when the runner's direct read of the same request fails too (offline, loopback)
t node scripts/test-upstream-outage.js
# A tool marks its own source's failure (sourceOutage) and never a request of ours; each converted tool declares its hosts, the keyless ones with a runner read (offline)
t node scripts/test-source-outage-marks.js
# The sweeps wait out the server's load-shed answer as it asks and judge every other 503 as it is (offline, loopback)
t node scripts/test-shed-answer.js
# Index self-serve registration tests (offline)
t node scripts/test-index-register.js
# Mainnet only: a testnet-only route is never stored, and a testnet-only registration is refused with the reason (offline)
t node scripts/test-testnet-listings.js
# Address poisoning: a file that moves money never reads an explorer's address history (offline)
t node scripts/test-address-sources.js
# Path-scoped sellers: an app under a prefix on a shared host (offline, crawl seam)
t node scripts/test-path-scoped-sellers.js
# Live probes go to the origin a seller's manifest is served from; a same-host https upgrade is re-asked once (offline, loopback)
t node scripts/test-index-probe-redirect.js
# A failed paywall verdict expires and is re-probed; a registration probes at once (offline, loopback)
t node scripts/test-index-paywall-recheck.js
t node scripts/test-paywall-probe-examples.js
# A seller below its paywall minimum is read daily from its own budget (offline, fake clock, loopback)
t node scripts/test-paywall-scoring-reads.js
# re-registration re-check: per-origin window + hourly route allowance
t node scripts/test-register-recheck-cooldown.js
# A registration answers by its deadline (202 pending) and stops starting probes past it.
t node scripts/test-index-register-deadline.js
# Settlement-derived proven-ness + discovery-gap honesty
t node scripts/test-settlement-proof.js
# "A venue with many payees is not one seller (multi-payTo index — offline)"
t node scripts/test-multi-payto.js
# Cert-transparency crt.sh→certspotter fallback (flaky-upstream resilience)
t node scripts/test-cert-transparency.js
# Revenue chart free-tier lane (free calls never priced as revenue; jsdom — offline)
t node scripts/test-revenue-chart.js
# Revenue date ranges (parser, ranged daily APIs with 400s, first-paint window, URL round trip; fixture ledger, port from the kernel, offline)
t node scripts/test-revenue-range.js
t node scripts/test-revenue-live-refresh.js
# MPP-by-rail Last settled: date only, "ours" when the newest settlement is ours (offline)
t node scripts/test-revenue-mpp-last.js
# Lightning sales (x402 lnbtc, L402, MPP) counted once on /revenue, /api/sales and the all-time figures (fixture ledgers, jsdom, offline)
t node scripts/test-revenue-lightning.js
t node scripts/test-revenue-aws.js
# Prices quoted in PROSE match real prices (meta + og descriptions, which docs-truth cannot see - offline)
t node scripts/test-price-prose.js
# "Live 402 quote (a priceless row learns its price from the challenge; unpriceable never becomes $0; PUT/PATCH/DELETE never probed — offline)"
t node scripts/test-x402-live-quote.js
t node scripts/test-live-quote-method-refused.js
t node scripts/test-live-quote-query-params.js
t node scripts/test-live-price-adopt.js
t node scripts/test-live-quote-body-redirect.js
t node scripts/test-probe-example.js
t node scripts/test-proto-pollution-guard.js
t node scripts/test-tool-judge.js
# Free /api/route judged answers are bounded per caller (boots a free server against a stub judgment endpoint - offline)
t node scripts/test-route-judge-limit.js
t node scripts/test-route-conversion.js
# A route that went free retires its learned price (issue #1365: re-register re-asks priced rows, GET 200 retires, carry-forward keeps it over the Bazaar snapshot - offline)
t node scripts/test-quote-retired-on-free.js
# An unpaid quote probe never runs a seller's free route: free-marked routes get no request, a POST gets one body, a refused route is held for days (loopback sellers on port 0, offline)
t node scripts/test-quote-probe-free-routes.js
# Per-request pricing: a seller's empty-accepts route is listed with its latest live quote and its time; fixed routes unchanged (offline)
t node scripts/test-per-request-pricing.js
# A per-request route is quoted again on the crawl cadence and on re-registration, ahead of the cap; fixed and free routes are asked exactly as before (offline)
t node scripts/test-per-request-requote.js
# A route the seller answers 410 Gone leaves the index and stays out across the Bazaar merge (offline)
t node scripts/test-gone-routes.js
t node scripts/test-gone-reask.js
# An undeclared route our reads find without a live 402 for 7 days leaves the index; declared and freshly proven routes stay (offline, fake clock)
t node scripts/test-index-live-proof.js
# A price belongs to the verb it was written for: a free GET beside a priced POST stays unpriced and the paywall probe asks the POST (offline, loopback)
t node scripts/test-index-method-price.js
t node scripts/test-manifest-price-string.js
t node scripts/test-payto-token-openapi.js
# A path the seller's manifest took back leaves the index though a registry row or its OpenAPI carries it; failed, partial and empty reads withdraw nothing (offline)
t node scripts/test-manifest-withdrawn-routes.js
t node scripts/test-index-template-route-merge.js
# A seller with no manifest name takes its API title; a route the manifest names keeps its own row beside a template; a price that varies by item says so (offline)
t node scripts/test-index-named-route-title.js
# One operation is one row: spellings of a template and a registry row beside the document's fold; offers on one endpoint stay apart (offline)
t node scripts/test-one-operation-one-row.js
# The seller's-eye check: each past seller report's record fails it, today's record from the same documents passes; the pass is sliced and pages on two checks in a row (offline)
t node scripts/test-seller-eye.js
# Request/response contracts read through local OpenAPI $refs (FastAPI shape); external, dangling and cyclic refs stay partial (offline)
t node scripts/test-openapi-local-refs.js
# Uncached /api/find and /api/route computes are budgeted per client; the seller summary is memoized (boots a server)
t node scripts/test-discovery-compute-limit.js
t node scripts/test-coingecko-rate.js
# Paid smoke buyer preflight: aimed anywhere but our own local server it refuses to run
# without a stated expected outcome, before any key read, client import or request (offline)
t node scripts/test-smoke-buy.js
# Smoke buy keeps the signed offer receipt (clean-room behavior test, local stub seller)
t node scripts/test-cleanroom-smoke-receipt-capture.js
# Paying scripts: signed amount priced from the known-assets table, own-target guard
t node scripts/test-buyer-guard.js
# Every script that signs a payment checks its target or is listed with its reason and cap (static scan, offline)
t node scripts/test-paid-scripts-guarded.js
# Every paid route's 402 challenge parses under the official x402 core schemas (five tags at most);
# boots the real server against a local facilitator /supported stub, never pays
t node scripts/test-bazaar-contracts.js
# The same sweep with the returning-wallet price on: each eligible route's 402 body carries the offer in fields and stays inside the byte bounds
t node scripts/test-bazaar-contracts-returning-wallet.js
# A 402's shortened example is replayed from /openapi.json; html-frames' example fits whole (offline)
t node scripts/test-replayable-example.js
# Our own listing text (every 402, /api/pricing, /openapi.json, /.well-known/x402) passes
# the listing screen and the hidden-character scan we hold sellers to (stub facilitator)
t node scripts/test-own-listing-screen.js
# The AgentCore payments recipe runs as written against our own 402 (stub AWS modules, stand-in seller, python3)
t node scripts/test-agentcore-recipe.js
# Standing red team (scripts/redteam-corpus.json): injection and tool-abuse payloads against
# the MCP connector, the seller judge, decide's planner, the fetch guard, the router's payer
# and report prose; fails on any attack that lands (stub judge, model and facilitator, port 0)
t node scripts/test-agent-redteam.js
# Every accept of every 402 asks list plus the chain's premium, raised to its
# floor, as /api/pricing publishes them (three rails, a stub facilitator).
t node scripts/test-accept-prices.js
# One dollar price, one base-unit amount at every token decimals: Tempo mint and check agree (offline)
t node scripts/test-base-unit-parity.js
# A throw in an x402 beforeVerify / beforeSettle hook answers the hook's declared choice: the
# wallet blocklist and the Arc contract-wallet gate refuse with their own reason (402, no settle,
# no sale, no idempotency commit, never the handler for a verify refusal), bookkeeping hooks pass;
# a payment header decoding to non-object JSON answers 4xx (real resource server + two paid boots)
t node scripts/test-x402-hook-throws.js

# @step 2: Offline suites (13 scripts, one process each)
# "x402-audit grader (deterministic scoring: TLS, cache hygiene, terms, info-leak → letter grade)"
t node scripts/test-x402-audit.js
# Finance-kit tests (Yahoo chart quote+history, Nasdaq earnings calendar — keyless live APIs)
t node scripts/test-finance-kit.js
# The stock-provider seam: switch, adapter contract, kit, packs and copy follow it (stub adapter, offline)
t node scripts/test-stock-provider.js
# Static copy (markdown trees, package READMEs, sample reports) names no stock tool, hidden pack or market.quote and promises no live quote while no stock provider is active
t node scripts/test-stock-copy-off.js
# Static copy (markdown trees, package READMEs, sample reports) names no Kalshi tool while KALSHI_TOOLS is off; the weather-market tools never name Kalshi
t node scripts/test-kalshi-copy-off.js
# Static copy names a RugCheck-backed tool or the token brief only on a line that names RUGCHECK_TOOLS
t node scripts/test-rugcheck-copy-off.js
t node scripts/test-databento-timeouts.js
# stock-history reads DBEQ.BASIC alone, bars at least 24 hours old, every answer labeled with its venues and not consolidated; refused on /ref and /aws (offline, stubbed)
t node scripts/test-stock-history-dbeq.js
t node scripts/test-databento-bar-range.js
t node scripts/test-databento-range-fallback.js
# "stock-quote: warm symbol answers with no upstream call, cold symbol with one; warmer ceiling (offline, stubbed)"
t node scripts/test-stock-quote-speed.js
# "Operator bulk seed route: token-only, bounded, same validation as /sell, dry by default"
t node scripts/test-operator-seed.js
# "MPP self-registration probe hint (optional path/method: validated, probed, kept only on success, persisted with the seed - offline)"
t node scripts/test-mpp-index-hint.js

# @step 3: Offline suites (218 scripts, one process each)
# Tollbooth CLI settles x402 + MPP from env (real CLI process vs stub facilitator; mppx + @x402/fetch buys settle once each; misconfig fails closed)
t node scripts/test-tollbooth-cli.js
# Tollbooth init: one command writes a 0600 config (fresh secret and admin token, refusals for a payTo without a facilitator and a root listing) that boots with --config (bots 402, browsers proxied free, the environment wins); a listed gate serves /.well-known/x402, answers the index probe and router 402, and the index's manifest reader lists it (real CLI process vs stub facilitator)
t node scripts/test-tollbooth-init.js
# Tollbooth CLI stops cleanly on SIGTERM/SIGINT: a request in flight is answered, exit 0; past the grace period it is cut, exit 1 (real CLI process)
t node scripts/test-tollbooth-sigterm.js
# What a site owner relies on: an empty setting, a broken stats file or a bad observe value never hides the site or charges by surprise
t node scripts/test-tollbooth-owner.js
# One signed payment buys one page, a page paid for is not lost, the counts add up, failing payments raise an alert
t node scripts/test-tollbooth-payments.js
# Every sequence of payment service answers, repeats and restarts, on every way the gate takes a payment (generated): money moved means a page or a true answer, never charged twice, one row per payment
t node scripts/test-tollbooth-states.js
# every kind of payment from its real client is accepted, and no copy changed in what nobody signed buys a second page (offline)
t node scripts/test-tollbooth-identity-fuzz.js
# A long header of one repeated character holds neither gate up
t node scripts/test-tollbooth-header-cost.js
# /tollbooth install snippet runs against the package for every mode (observe, bots, strict, all; PoW unlock, stock x402 buy vs stub facilitator)
t node scripts/test-tollbooth-landing.js
# /crawler claims vs the real crawl (robots exemptions, fallback documents, User-Agent on every probe - offline stub origins)
t node scripts/test-crawler-page.js
# /contribute: every script and file it names exists; free-tier allowlist, route recording and pack pricing rules match the code (offline)
t node scripts/test-contribute-page.js
# /integrations pages: installs carry every imported package, credits copy reads the sales switch, shape note and tool cards derived (offline)
t node scripts/test-integration-pages.js
# /workflows chains: no step after a markdown producer takes HTML or CSV; copy promises only what steps return (offline)
t node scripts/test-workflows-page.js
# /SKILL.md agent-onboarding sheet (frontmatter, section order, every named route registered, house style - offline)
t node scripts/test-skill-md.js
# Manifest resources[] dedup (a tool registered under 2 HTTP methods lists its URL once, not twice)
t node scripts/test-manifest-resources-dedup.js
# AVM validity guard (short-window Algorand payment rejected pre-handler, no upstream burn — offline)
t node scripts/test-avm-validity.js
t node scripts/test-decide-index.js
# The decide export and concurrent crawls of large OpenAPI documents hold the event loop in bounded slices, with the same rows as one turn (offline)
t node scripts/test-loop-slices.js
# The decide export streams only the rows changed since the service's cursor, the whole index without one (offline)
t node scripts/test-decide-export-changes.js
# The persist, the decide export, the board scans and the discovery walk take turns: first come first served, long runs give way at yield points, none starves (offline)
t node scripts/test-heavy-turns.js
# Decide BM25 index in typed arrays: same scores, tie order, filtered searches and suite plans as the Map-and-Set index it replaced, over a mutation sequence (offline)
t node scripts/test-decide-lexical.js
t node scripts/test-decide-planner.js
# Decide specialized planners: one seam each, router threshold and fallback, seller neutrality, synthetic suite plan-only (offline)
t node scripts/test-decide-harness.js
t node scripts/test-decide-execute.js
# Execute runs independent plan steps at once: one run budget reserved per leg, deadline and drain on every step (offline)
t node scripts/test-decide-execute-parallel.js
t node scripts/test-decide-feedback.js
t node scripts/test-decide-site.js
# The served checks (connector, annotations, titles, landmarks, wrong methods) on a server that shows the decide tools, as production does (local boot, stub service)
t node scripts/test-decide-shown.js
t node scripts/test-decide-cost.js
t node scripts/test-decide-reconcile.js
# Decide instrumentation: planner version, text-free plan shape, run join, skip codes, own-traffic flag, operator stats (offline)
t node scripts/test-decide-instrumentation.js
# Decide sync cursor: kept across a source 503 or 429 before any row (offline)
t node scripts/test-decide-sync-cursor.js
# Decide as a buyer meets it: valid 402s that name each depth's price and carry the whole example, the execute example runs as written, an unknown decisionId is a free 404, prices
t node scripts/test-decide-paywall.js
DECIDE_TEST_PG_URL=postgres://decide@127.0.0.1:5432/decide_test t node scripts/test-decide-pg.js
t node scripts/test-image-gen-kit.js
# Leaderboard chain config (right token on the right rail; testnets excluded — offline)
t node scripts/test-leaderboard-chains.js
# /x402-stats settlements by chain: every rail a row, the other EVM rails read by src/evm-chain-boards.js (offline)
t node scripts/test-evm-chain-boards.js
# Discovery strict-source filters (testnet + junk origins)
t node scripts/test-discovery-filter.js
# Registry discovery folds each page as it arrives: same published maps as the whole-list fold, a failed walk publishes nothing, lower peak heap (offline)
t node scripts/test-discovery-streaming.js
# The Celo facilitator feed: registry row 4 walked at its 100-row page, strict, tools synthesized, a failed page publishes nothing (offline fixture)
t node scripts/test-celo-discovery-feed.js
# Index warm-start (crawl cache survives a redeploy; no half-crawled marketplace — offline)
t node scripts/test-index-warmstart.js
# The file warm start screens each row's request contract before any lookup (counted, offline)
t node scripts/test-contract-prewarm.js
t node scripts/test-index-persist-last-good.js
# A crawl read of ours that did not complete keeps the last good entry: no unroutable seller, no backoff (offline)
t node scripts/test-crawl-read-incomplete.js
# A seller row's failed-read, unresolved-host and stale states: the error is kept and reads plainly, a host name unresolved for a whole run is the seller's, a listing not re-read turns stale and later leaves, a route's live 402 is a paywall reading, and a host the index does not hold has a state (offline, made-up hosts)
t node scripts/test-seller-data-states.js
# /api/index?seller= as served: priceUsd on every row, no callable-now without a 402 from the route, stale and registry-only rows, and the not-listed answer (FREE_MODE boot, seeded index)
t node scripts/test-seller-row-answers.js
# A seller without /.well-known/x402 keeps its catalog when its /openapi.json, /agents.json or /llms.txt answers 304 (offline)
t node scripts/test-index-fallback-304.js
# A crawled entry keeps the slim manifest; a 304 derives the same catalog from the packed body (offline)
t node scripts/test-index-slim-manifest.js
# A seller's own payTo outranks a registry's record of an old wallet, across re-crawls (offline)
t node scripts/test-seller-payto-precedence.js
# Crawl load is per operator, not per origin; the register global cap is a backstop (offline)
t node scripts/test-crawl-politeness.js
# Seller load controls: unchanged documents double the revisit wait to a cap, per-host daily budget, Retry-After holds, store-down floor (offline)
t node scripts/test-seller-load.js
# The real crawl backs off unchanged origins, waits out Retry-After and a spent budget, never touches a skipped entry, never holds the router (offline)
t node scripts/test-crawl-revisit.js
# A scheduled read of unchanged documents parses and derives nothing, keeps its rows and labels, and writes no stored row (offline)
t node scripts/test-crawl-unchanged-reuse.js
# The document and price cadences stated to sellers keep their defaults: 30-minute cycle, back-off to 12 h, slow origins 6 h, prices weekly (offline)
t node scripts/test-seller-cadence-defaults.js
# A registration never spends a domain's day, a turn we skipped moves the listing hold, a held probe notes nothing, the slow cycle is by the clock (offline)
t node scripts/test-crawl-own-limits.js
# Live price reads keep their weekly clock across crawls; a route above every router tier is read weekly at most; the paywall probe asks the cheapest route (offline)
t node scripts/test-quote-weekly.js
# One route gets one unpaid price read per interval whatever makes it due, one retry after no answer, one passing paywall check; a week of crawls on a fake clock (offline)
t node scripts/test-route-probe-interval.js
# The crawl cycle with its persist and the hourly registry discovery take turns and never overlap; cadences unchanged, three days on a fake clock (offline)
t node scripts/test-index-work-turns.js
# A stored seller's rows hold each repeated short text once; every reader answers the same and the rows take at least a tenth less heap (offline)
t node scripts/test-index-row-intern.js
# An origin whose documents moved to another seller is counted on its own day; the seller they land on keeps its day and its crawl (offline)
t node scripts/test-crawl-redirect-budget.js
# 300 origins behind one landing host are read in turn, oldest read first, one after another; a held crawl casts no tally vote and its turn reads landing (offline)
t node scripts/test-crawl-landing-turns.js
# A cycle with healthy origins backed off still measures its health on them: 1000 origins, 200 dark (offline)
t node scripts/test-crawl-cycle-health.js
# A cycle is read as failing on our side per operator, at ten or more, and only when our own control read fails too (offline)
t node scripts/test-crawl-our-side-verdict.js
# The MPP index obeys the seller load controls: day budget, Retry-After holds, CRAWL_SLOW_ORIGINS (offline)
t node scripts/test-mpp-seller-load.js
# The router's probe is sent with the day spent, counted apart and never waits on the store; 429 holds and failed-buy resets (offline)
t node scripts/test-router-probe-load.js
# The router asks a POST seller that refuses {} once more with its published example, and pays only on the 402 that answers the caller's body (offline)
t node scripts/test-router-probe-example.js
# Each component sends its own User-Agent: crawler, probe, router, caller-driven fetch tools; none sends the bare Agent402/1.0 (offline)
t node scripts/test-user-agents.js
# Every outbound request in src/ goes through the egress guard, writes its host, or is listed by file with its hosts and why (offline)
t node scripts/test-egress-guard-scan.js
# Index warm-start is incremental (NDJSON twin parsed a batch per turn; no event-loop hold; legacy fallback — offline)
t node scripts/test-index-ndjson-warmstart.js
# A large seller's entry splits into parts and assembles deep-equal; one changed part; shrink to one row; a mix of two saves refused (offline)
t node scripts/test-index-parts.js
t node scripts/test-stall-profiler.js
t node scripts/test-crawl-pass-alloc.js
# A crawl cycle whose every document changed, and the readers after it, allocate under a bound per stored row; the classifier, the reference resolver, the kept exclusion verdicts and the route index heap figure pinned (offline; a child with --trace-gc-nvp)
t node scripts/test-crawl-cycle-alloc.js
# A packed document the index keeps (manifest body, OpenAPI rows) is the whole of its own backing store, never a cut of the shared 64 KB pool slab; the same index built both ways stores the same rows and answers 320 route queries and the directory byte-identically (offline; two children)
t node scripts/test-packed-body-exact.js
# A seller whose documents did not change is read from its derivation's kept document rows when a probe wrote one of its rows: no parse, under 0.6 of the allocation, and stored rows, directory and 320 route answers byte-identical to a full derivation over seven mixed passes, three seeds (offline)
t node scripts/test-crawl-reuse-from-base.js
# The route index screens an entry's rows for injection in the listing screen's pool before posting it: same verdicts as inline, less main-thread CPU, a 503 falls back inline (offline; worker threads)
t node scripts/test-index-injection-offload.js
# A seller's service key is carried across stores by a digest of the fields it reads and built afresh on any change, a row re-priced in place included (offline)
t node scripts/test-service-key-carry.js
# The readers a crawl cycle invalidates rebuild from all-new rows with no long turn of our own work, and the sliced categories reader answers the one-turn one's counts (offline)
t node scripts/test-readers-turns.js
# The directory's sliced walk reads each origin's entry when it reaches it, so rows stored during a walk are screened once, not walked in their replaced form and screened again (offline)
t node scripts/test-flatten-current-entry.js
t node scripts/test-offload-stalls.js
# The seller summaries after a crawl cycle: the reader's turn stays short, the rebuild runs in slices; deletions read at once; failing or overdue slices fall back to an in-line build (offline)
t node scripts/test-routable-summaries-turns.js
# A registry-fallback crawl of a 77k-row seller takes its whole-list passes across turns (offline)
t node scripts/test-fallback-crawl-turn.js
# A crawl cycle on a production-sized index (discovery, two full cycles, the MPP crawl) holds no turn long: one crawl's step per loop iteration, the route index's slices on time (offline)
t node scripts/test-crawl-cycle-turns.js
t node scripts/test-gc-external-limit.js
# The same cycle on a heap of 1.5 GB of live rows, with long documents and registries: our own turns bounded and named outside marking collections, new slices counted, sliced equals whole, readers see whole entries (offline; a child process with its own heap flags)
t node scripts/test-crawl-cycle-heap-turns.js
# The crawl's whole-list stretches (the cycle's plan, the quote pick's ranking, the fallback stores) are named spans, each its turn's work (offline)
t node scripts/test-crawl-turns-named.js
# The index's per-row and per-entry memos are kept on their keys, not in WeakMaps: no weak-table slot per row (ephemerons are settled inside a full collection's pause), memo bytes a row bounded, answers equal to a fresh read (offline; a child process with --expose-gc)
t node scripts/test-key-memo.js
# A document at the crawl's size cap is parsed in a child process and rebuilt a piece per lane turn: turn bound, same entry as the in-place path, invalid and over-size as before, parser failures fall back (offline)
t node scripts/test-crawl-parse-off-loop.js
# An OpenAPI operation that reaches a container past the cap is counted, logged and not read; every other operation is read as before, on both parse paths, and the walk's longest step over it stays short (offline)
t node scripts/test-operation-size.js
# No document under the crawl's byte caps ends the server through its parser: shapes searched for heap per character, run at the caps under the image's NODE_OPTIONS (offline)
t node scripts/test-crawl-parse-contained.js
# The image's V8 old-generation ceiling leaves a full collection's trigger room above the live heap, read from the runtime under the image's NODE_OPTIONS (offline)
t node scripts/test-heap-headroom.js
# A document too long to parse in place is not parsed in place when the parser cannot start, times out, is paused or stopped; CRAWL_PARSE_WORKER=off still parses it (offline)
t node scripts/test-crawl-parse-large-fallback.js
# An origin whose document the crawl did not parse waits out the parser's memory of it: scheduled turns make no request, explicit crawls still read, the entry is kept (offline)
t node scripts/test-crawl-kept-backoff.js
# Ledger and index figures behind the stalled routes build across turns
t node scripts/test-stall-routes.js
t node scripts/test-manifest-input-schema.js
t node scripts/test-request-timing.js
t node scripts/test-surface-memo.js
t node scripts/test-load-shed.js
t node scripts/test-stall-alarm.js
# A paid call whose handler runs past its bound pages, slugs only; declared-slow routes use their own budget (offline)
t node scripts/test-slow-paid-alarm.js
t node scripts/test-perf-budget.js
# Crawl cadence copy is derived (served pages cannot advertise a cadence we do not run — offline)
t node scripts/test-crawl-cadence.js
# CI lane gating (every test lane blocks deploy/publish; Chromium only where a script needs it — offline)
t node scripts/test-ci-gating.js
# No workflow or CI script pulls an image from Docker Hub: service images, containers and builds read the digest-pinned mirror (offline)
t node scripts/test-ci-image-registries.js
# A sharded lane runs every script it names in exactly one shard (dry run of every shard, mutated copies must fail)
t node scripts/test-ci-shards.js
# The local runner of deploy.yml's test job plans every step that calls a test, skips only by a listed rule (offline)
t node scripts/test-run-test-job.js
t node scripts/test-port-hygiene.js
# No suite judges its own work on the wall clock: spans on the ours clock, a short reasoned list where wall time is measured (offline)
t node scripts/test-wall-clock-timing.js
# The listing screen's costliest input stays within a CPU bound beside a fresh baseline, and its reading count is pinned (offline)
t node scripts/test-listing-screen-cost.js
# Long listing-screen work runs in its worker pool with the same verdicts over a corpus, frees the loop, answers busy past its queue (offline)
t node scripts/test-listing-screen-offload.js
# seller-dossier screens its rows in slices on the largest seller: the same answer, no long turn (offline)
t node scripts/test-seller-dossier-turns.js
# seller-dossier reads a long listing in chunks: unchanged verdicts up to 8,000 characters, unscreened never printed as a match (offline)
t node scripts/test-seller-dossier-listing-finding.js
# one question, one answer: a row's seller text instructs its reader by one reading (served screen, ranking, dossier flag) (offline)
t node scripts/test-seller-dossier-row-exclusion.js
# A whole-suite skip fails under CI when its dependency is missing; a split suite runs its rate-free checks without the table (offline)
t node scripts/test-no-silent-skips.js
# A suite starts this Node (process.execPath), never the first node on PATH (offline)
t node scripts/test-spawn-exec-path.js
# Every suite that reaches src/ takes a stats store of its own with its first import
t node scripts/test-stats-store-hygiene.js
# scripts/lib/boot-server.js: PORT=0 boots read the bound port back, two at once get two ports, a crash rejects with its log (boots the server; offline)
t node scripts/test-boot-server.js
# Home hero first-party figures: served with an as-of each, no dash or loading placeholder, a slow source never holds the page (boots the server; offline)
t node scripts/test-home-proof.js
# Stubbed fetches route by the parsed host (scripts/lib/url-host.js), never a URL substring; older files frozen with counts (static; offline)
t node scripts/test-url-host-match.js
# Every offline suite pins its stores first
t node scripts/test-offline-stores-import.js
# test-all waits for the seller index before its strict sweep and fails naming the state if it never loads (stub server; offline)
t node scripts/test-all-index-wait.js
# A child's JSON result is read with childJson, never as its last line (offline)
t node scripts/test-child-json.js
# No em dash in a shipped package file or a workflow issue body (read from each package's files allowlist - offline)
t node scripts/test-no-em-dash-shipped.js
# A public issue body carries reasons and ids, never a dollar figure (workflow bodies + the quoted runner log lines - offline)
t node scripts/test-public-issue-figures.js
# No scheduled job prints a sales or payer count, a balance, a spend figure or a strategy sentence in its public log or issue (offline)
t node scripts/test-public-log-figures.js
# Dev-branch sync moves the branch only when merging it would change nothing on main (throwaway git repos - offline); merge-on-green.sh refuses on changes requested on the head SHA and waits for an outside review only with --outside-review (stubbed gh - offline)
t node scripts/test-sync-dev-branch.js
# merge-on-green.sh merges only on a clean Snare block and the other five reviews recorded, posted by the owner, a member or a collaborator for the exact SHA it merges (stubbed gh - offline)
t node scripts/test-snare-verdict.js
# merge-on-green.sh --outside-review refuses when the outside reviewer's summary of the SHA it merges lists ANY item under "To fix before merging", any severity; a summary in neither known form refuses (fixture comments - offline)
t node scripts/test-outside-review-summary.js
# merge-on-green runs only from a checkout at the tested head (its own directory resolved, never /dev/fd), and refuses at once when our PR's head has no push-event run (offline, stubbed gh and git)
t node scripts/test-merge-on-green-checkout.js
# Deploy and publish secrets are read only by jobs under the production environment; canary and test keys stay repository-wide (offline)
t node scripts/test-deploy-secrets-environment.js
# Free tier is an allowlist: a tool on no list is wallet-only by default (offline)
t node scripts/test-free-tier-allowlist.js
# Flagship answers carry an additive next call (search -> answer, plan -> execute) - offline
t node scripts/test-next-call.js
# Licensing split stays legible: server AGPL, every published package MIT with its own LICENSE + repository.directory (offline)
t node scripts/test-package-licenses.js
# OFL 1.1 condition 2: a redistributed font ships its licence
t node scripts/test-font-licenses.js
# CI tree gate (a merge may skip the suite ONLY on a tree that already passed it — offline)
t node scripts/test-ci-tree-gate.js
# Single-resource x402 manifest (spec 402-body shape; chains reach an OpenAPI-sourced row — offline)
t node scripts/test-single-resource-manifest.js
# A manifest resource written verb-first before a URL ("POST https://host/v1/x") reads as that
# verb's route; a row stored in the earlier shape is replaced at the next read (offline)
t node scripts/test-manifest-verb-led-resources.js
# Seller catalogue payment terms reach the index row in all three shapes (nested accepts, flat
# fields, one service-wide block); base-unit amounts are never read as dollars (offline)
t node scripts/test-manifest-catalogue-payment.js
# Manifest payment terms become seller payment fields (clean-room behavior test, offline)
t node scripts/test-cleanroom-payment-fields.js
# Seller text served as values we build, by structure: networks, contract field names and
# body paths, a row's name, payee and currency decoding, MPP paths, the human board (offline)
t node scripts/test-seller-text-structural.js
# The serve rules' version moves with their sources, so the directory store rewrites old rows (offline)
t node scripts/test-listing-serve-version.js
# Submission slot release (30d dead, outage guard fails closed, settled sellers never released — offline)
t node scripts/test-submission-release.js
# Slot release: rowless submissions age out, each cycle logs the release outcome (offline)
t node scripts/test-slot-release-health.js
t node scripts/test-tunnel-submissions.js
# Browser pool admission (A402-08 bounded queue, deadline, disconnect-abort — offline)
t node scripts/test-render-queue.js
# MPP_CHALLENGE_NETWORKS default verified against installed mppx registry (drift guard — offline)
t node scripts/test-mpp-shim-mppx-registry.js
# Report economics (every card/agent/monitor price clears MEASURED worst-case upstream, not a declared cap - offline)
t node scripts/test-report-margins.js
# Untrusted-content provenance (R-14 — external page/search content carries untrustedContent; extract/render/search marked — offline)
t node scripts/test-provenance.js
# search-suggest's Wikipedia opensearch read: request, User-Agent, answer shape, credit, serial reads and per-minute ceiling (offline)
t node scripts/test-search-suggest-source.js
# /v1 gateway described as this service's product on every surface that describes it (offline)
t node scripts/test-gateway-product-copy.js
# /terms passes the model providers' terms on (Model outputs section, gateway bullet) (offline)
t node scripts/test-terms-model-outputs.js
# x402-trending momentum tool (organic score, sorts, WoW activation, history persistence — offline)
t node scripts/test-x402-trending.js
# ticker pack kit (offline)
t node scripts/test-ticker-pack-kit.js
t node scripts/test-ticker-pack-pace.js
# filer-written EDGAR documents: byte caps, linear readers, the parse worker's deadline (offline)
t node scripts/test-edgar-xml-bounds.js
t node scripts/test-dossier-inputs.js
t node scripts/test-report-inputs.js
# The research plan must never collapse silently into a one-search report.
t node scripts/test-research-planner-guard.js
t node scripts/test-research-subquestion-rerank.js
# Research retrieval: canonical URLs, the per-site cap, passages past a page's opening, recency, the reranker reading passages (offline)
t node scripts/test-research-retrieval.js
# Research retrieval eval: recall and supported share, before and after, from the recorded fixture (offline)
t node scripts/eval-research-retrieval.mjs
# Research citation density: lists keep their lead-in, a figure's or quote's citation follows it, uncited paragraphs counted; the recorded research-max pair (offline)
t node scripts/test-report-citations.js
# github-repo on the Software Heritage archive: fields, nulls with reasons, no personal data, the pace (offline, stubbed)
t node scripts/test-github-repo-swh.js
# No catalog tool reads GitHub's API (scan, declared hosts, the rebuilt tools run with fetch recorded)
t node scripts/test-no-github-api-tools.js
t node scripts/test-linkedin-article-kit.js
# Stellar marketplace page tests (offline, fixture snapshot)
t node scripts/test-stellar-page.js
# What-is-x402 pillar page tests (offline, fixture snapshot)
t node scripts/test-what-is-x402-page.js
# What-is-MPP page tests (offline)
t node scripts/test-what-is-mpp-page.js
# robots-check ReDoS regression (wildcard cap, normal robots.txt behavior — offline)
t node scripts/test-robots-redos.js
t node scripts/test-outside-text.js
t node scripts/test-sitemap-scan.js
# transcribe's refusal for our own billing limit names our side and no vendor (offline)
t node scripts/test-stt-billing-limit.js
# transcribe makes one more upstream attempt on a transient failure, inside its cap and its counters (offline)
t node scripts/test-stt-retry.js
# transcription answers carry a language: upstream, hint, or the transcript's words
t node scripts/test-stt-language.js
# format "srt" adds SubRip subtitles cut from the word timestamps: one upstream call, price and example unchanged (offline)
t node scripts/test-stt-srt.js
# rwa-asset joins only the requested asset's market row (offline)
t node scripts/test-rwa-asset-own-row.js
# filing-watch form filter reads the full recent list and older filing files, bounded reads (offline)
t node scripts/test-filing-watch-older-files.js
# cpi-yoy lists unpublished months; world-bank default end year is last year (offline)
t node scripts/test-macro-dates.js
# flight-search refuses a date as past only before today's date in UTC-12 (offline)
t node scripts/test-flights-local-date.js
# weather tools keep a missing precipitation value as null, never 0 mm (offline)
t node scripts/test-weather-null-precip.js
# Place lookup and the place input, ensemble probabilities, market brackets and board (caller-sent prices only), forecast windows and thresholds (offline, stubbed fetch)
t node scripts/test-weather-probability.js
t node scripts/test-weather-energy.js
# climate-projection: one read per call at the cell, kept yearly aggregates, refusals, upstream failures keep nothing (offline, stubbed fetch)
t node scripts/test-climate-projection.js
# Marine forecast and sea windows, flood outlook against return levels, air quality and pollen forecast, elevation profile, forecast accuracy (offline, stubbed fetch)
t node scripts/test-weather-hazard.js
# licensed-media-search: license and credit line per file, explicit files left out, plain search words, nextOffset continues, upstream failures are 5xx (offline, stubbed fetch)
t node scripts/test-licensed-media.js
# launch-check: each check from its read, ready true/false/null, a failed read is never a finding, a page robots.txt closes is not read (offline, stubbed readers)
t node scripts/test-launch-check.js
# launch-pack: four steps on the caller's URL merged into one ranked, deduplicated fix list; not-checked apart; a bad URL refused (offline, stubbed steps)
t node scripts/test-launch-pack.js
# site-from-data: a zip a reader opens, values escaped, script addresses replaced, unsafe placeholder spots refused, slugged paths, caps (offline, pure CPU)
t node scripts/test-site-from-data.js
# official-site: an official site found, a redirect to a realty company or a rental listing flagged and never chosen, none when nothing qualifies, candidates without a search, an armed run settles before its web request (offline, stubbed search and port-0 sites)
t node scripts/test-official-site.js
# Site climate-risk report (past year, flood outlook, 2050 projection), and the two weather card products removed for good (offline, stubbed fetch)
t node scripts/test-weather-report.js
# Weather calculators against published values: sun times, heat index and wind chill, EPA AQI breakpoints, degree days, WMO codes (offline, no fetch)
t node scripts/test-weather-calc-kit.js
# Parse kit: number-words, encoding-detect, log-timestamps, csv-aggregate, json-lint; time-convert zones; csv-to-json delimiters (offline)
t node scripts/test-parse-kit.js
# IPO filings list each accession once across pages (offline)
t node scripts/test-ipo-dedupe.js
# 13F amendments apply oldest first (offline)
t node scripts/test-13f-amendment-order.js
# Insider reports keep only Form 4 filings whose issuer is the company (offline)
t node scripts/test-insider-issuer-filter.js
# Insider report holdings read the last trade of the latest day; totals name each buyer and seller with exact counts (offline)
t node scripts/test-insider-report.js
# EDGAR financials pick ~3- and ~12-month periods; fallback tags labeled as what they measure (offline)
t node scripts/test-edgar-period-pick.js
# 13G cover: an empty or absent tag falls through and reads as unknown, never 0 (offline)
t node scripts/test-13g-cover-fallback.js
# S3 wire for backup and dataset snapshot: list not HEAD, per-segment path signed as sent, no content-length on a Buffer PUT (stubbed fetch, offline)
t node scripts/test-backup-s3-wire.js
# load-shed boot warm-up default is five minutes (offline)
t node scripts/test-load-shed-warmup.js
# the discovery documents answer their last good copy while the load gate sheds, not a 503 (boots a FREE_MODE server)
t node scripts/test-discovery-snapshots.js
# deploy job redeploys the render/media worker when a push changes its import closure or image inputs (offline)
t node scripts/test-worker-deploy-step.js
# Relay Workers: the caller's signal rides the upstream fetch; refusals before any upstream call; one compatibility date (offline)
t node scripts/test-relay-workers.js
t node scripts/test-decide-deploy-step.js
# variable upsert never starts its own deploy; ClawHub publishes last (offline)
t node scripts/test-deploy-release-order.js
# sbom job: CycloneDX SBOMs of the server and published packages uploaded on every main push, gating nothing (offline)
t node scripts/test-sbom-ci.js
# ClawHub release helper: retries only the write rate limit, never publishes after a failed inspect (fake CLI, offline)
t node scripts/test-clawhub-release.js
t node scripts/test-heap-sampling.js
t node scripts/test-network-names-own-keys.js
t node scripts/test-email-text.js
t node scripts/test-mcp-version-pins.js
# The heartbeat's MCP install-pin check: a served agent402-mcp version npm lacks reads missing; an unreadable site or registry reads unknown (offline, stub site + stub registry)
t node scripts/test-mcp-pin-on-npm.js
t node scripts/test-env-num.js
# post-deploy has() counts a needle only in a 2xx answer (runs the workflow's shell function locally)
t node scripts/test-deploy-has-status.js
# ffmpeg/ffprobe read a downloaded body as a local file of a named format (stub runner, offline)
t node scripts/test-media-input-args.js
# safeFetch timeoutMs bounds the body read too (local trickle server, offline)
t node scripts/test-safefetch-body-timeout.js
# yaml-to-json refuses aliases that expand past the JSON size cap (offline)
t node scripts/test-yaml-alias-cap.js
# every call into the outside-seller buyers is a listed caller that books against the shared spending ceilings (offline, source read)
t node scripts/test-buyer-callers.js
