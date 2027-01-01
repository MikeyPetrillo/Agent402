# Test list for the test-unit-a2 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-a2 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (27 scripts, one process each)
# /.well-known/x402 manifest contract (envelope + payment + capabilities + discovery)
t node scripts/test-x402-manifest.js
# MPP subscription rail-canary gate (canary product is never advertised and is mintable only for a heartbeat-token caller; boots a real server, spends nothing)
t node scripts/test-mpp-subscription-canary-gate.js
# MPP monitor manage routes take the token from X-Manage-Token, a JSON body or ?token=, and answer no-store with no referrer (boots a real server, spends nothing)
t node scripts/test-mpp-manage-token.js
# /api/leaderboard envelope (spec, defaults, per-row shape — MCP top_x402_sellers piggybacks on this)
t node scripts/test-leaderboard-envelope.js
t node scripts/test-leaderboard-self-view.js
t node scripts/test-contested-wallet-name.js
# Payer concentration on leaderboard rows (no payer address leaks; both axes trip the flag)
t node scripts/test-payer-concentration.js
# MCP call_tool contract (canonical + flattened + stringified + wallet-refusal + self-correction envelope)
t node scripts/test-mcp-call-tool-contract.js
# Hosted MCP serverInfo.version is the registry package version with the build as semver metadata; the image copies mcp/package.json (boots free mode on port 0)
t node scripts/test-mcp-server-version.js
# Exposure hardening (A402-11/12/13 no X-Powered-By; security.txt; health gates flags; credential-free MCP CORS — spawns child)
t node scripts/test-security-headers.js
# Document headers: pages always, JSON API paths never, an HTML answer under /api again; COOP and CORP by answer (offline, in-process)
t node scripts/test-security-headers-unit.js
# Security header set per surface class: page, API 200, 402, 404, operator 404, /mcp, static documents, redirects, parser-refused requests (boots paid-mode on port 0)
t node scripts/test-security-header-surfaces.js
# www and platform-host redirects decide on Host; a forged X-Forwarded-Host changes nothing (offline, in-process)
t node scripts/test-host-redirects.js
t node scripts/test-algorand-page-deadline.js
# crawl kit (offline)
t node scripts/test-crawl-kit.js
# large site crawl (offline stub site: per-page quote, robots.txt on every hop, one origin, page/byte/time caps, one crawl at a time)
t node scripts/test-crawl-large.js
# AI-visibility operator script (stub site on port 0: robots per AI agent, llms.txt shape, discovery documents, sitemap coverage)
t node scripts/test-ai-visibility.js
# page-change kit (fixture server on port 0; a DNS lookup is the only network touch)
t node scripts/test-page-change-kit.js
# policy-finder (offline stub site: discovery on one domain, dates, the version current as of a date, conflicts, per-page price)
t node scripts/test-policy-finder.js
# one evidence scale and one confidence scale across the extraction packs (offline: examples, the answer paths, the source's confidence words)
t node scripts/test-evidence-scale.js
# policy change alerts (offline: the baseline read, daily checks, one signed POST per change, the shared store's cap and cancel)
t node scripts/test-policy-alerts.js
# robots.txt gate for caller-named URLs: the rule, its cache, every gated route against a stubbed robots.txt, and no kept page content (boots free mode on port 0, offline)
t node scripts/test-robots-gate.js
# email-guard (offline: MIME reader, HTML worker, header, link and text signals)
t node scripts/test-email-guard.js
# Office files (offline: xlsx, docx and pptx read back by an independent zip reader; caps, no-formula, no-egress, timing)
t node scripts/test-office-create.js
# Memory v2 unit tests (grants, counters, audit chain, recall)
t node scripts/test-memory.js
# The local embedding's token hash: unchanged for strings, string-coerced and bounded.
t node scripts/test-memory-fnv1a.js
# Security regressions (proto-pollution, input-DoS, 500-hardening)
t node scripts/test-security.js

# @step 2: Offline suites (7 scripts, one process each)
# "Settlement reconciliation (facilitator said paid vs chain says landed — offline)"
t node scripts/test-settlement-reconcile.js
# "Tollbooth x402 middleware mode + MPP (real @x402/express settles after the handler; real mppx client buys over the MPP wire; stub facilitator — offline)"
t node scripts/test-tollbooth-mpp.js
# "Buyer wallet trend (a self-funding wallet that FALLS is unexplained; a transient in-flight dip is not — offline)"
t node scripts/test-buyer-balance-trend.js
# "Spending-wallet chain words (five hanging RPCs read side by side under one deadline, unknown not a stall; offline)"
t node scripts/test-upstream-buyer-status.js
t node scripts/test-funding-runway.js
# One early mail to the operator per wallet running low (offline)
t node scripts/test-funding-notice.js
# "Stepped sort equals the engine's sort (same comparisons, same order; offline)"
t node scripts/test-timsort-steps.js

# @step 3: Shared limits (REAL redis: the counter primitive on both backends, two Redis instances read one count, a store that does not answer is a miss and never an exception; then two servers and two control replicas on one Redis: a breaker, a money guard and a budget counted on A refuse on B, an operator session minted on A is honoured and revoked on B, the judge's token ceiling and a wallet's in-flight runs are summed across A and B)
t node scripts/test-shared-limits.js
t node scripts/test-shared-limits-crossprocess.js
# The operator wrong-credential and sign-in form budgets hold across servers and restarts on one Redis, and a server whose Redis does not answer counts on its own (REAL redis)
t node scripts/test-operator-budget-shared.js
# A flood of failed credits keys keeps one fixed counter per client on the store (REAL redis).
t node scripts/test-credits-badkey-redis.js
# MPP session payments with their channel state on a REAL redis (every scenario of the offline suite, the restart through a new store instance)
t node scripts/test-mpp-sessions-redis.js
# xDataSpend and routerSpendWindow in a new process
t node scripts/test-spend-words-shared-redis.js
# topBuyerFailures read the same on a container that served none of the failures; a refusing store leaves this process's own word.
t node scripts/test-top-buyer-failures-redis.js
# A wallet session signed out on one server is refused by a second and by one started later (REAL redis)
t node scripts/test-wallet-sign-out-redis.js
# A connector grant revoked on one replica is refused on another at once; an unrevoked grant is served from the kept copy with one shared-store read (two replica processes on one REAL redis)
t node scripts/test-grant-revocation-redis.js
# The spend statement's per-account bound and spent proofs hold across two servers on one REAL redis; another wallet is still served
t node scripts/test-spend-statement-limits.js
# Revocation across servers on one Redis: an operator session signed out or rotated on one server is refused by another (REAL redis)
t node scripts/test-session-revocation-redis.js
# A close made while a connect is still in flight ends that connect too.
t node scripts/test-shared-redis-close.js
# The in-flight run cover: memory, a store that does not answer (local ledger decides), and real Redis.
t node scripts/test-inflight-cover-shared.js
# The judge's daily token ceiling on the Redis backend (the memory half runs in its own lane).
t node scripts/test-tool-judge.js
# An already-on-chain settle recovers only this request's own transfer; replays across two servers on one Redis never answer twice.
t node scripts/test-settle-onchain-proof.js
# The CoinGecko minute and day caps are one budget across two servers on one Redis
t node scripts/test-coingecko-shared.js
# A response-cache hit carries the original read time (fetchedAt), cached: true and an Age header (REAL redis)
t node scripts/test-live-read-time-redis.js
# The hard daily upstream ceilings are one count across two containers on one Redis: A spends the ceiling, B refuses after its sync.
t node scripts/test-upstream-hard-caps-redis.js
# The upstream call budgets read the day's count across a deploy: a new process's word comes from the shared day, not its own count.
t node scripts/test-upstream-budgets-shared-redis.js
# A sub-cent Algorand settle refusal in one process withdraws that accept in another after one shared read.
t node scripts/test-avm-subcent-shared-redis.js
# Seller registration limits (x402 and MPP, per IP and global) are one count across two servers on one Redis, with each process's own count as the floor.
t node scripts/test-registration-limits-redis.js
# Hang-up settlement with the booted server's forgiveness budget on the shared store (Part 2 keeps REDIS_URL under a per-run prefix).
t node scripts/test-hangup-settlement.js
# A buyer who leaves while the settle waits on the shared store is charged and booked as owed, and its forgiveness ticket is released, not counted as abandoned (REAL redis)
t node scripts/test-hangup-claim-wait.js
# The settle-failure breaker writes through to the shared store: a trip on one process pauses the other.
t node scripts/test-gateway-settle-breaker.js
# The settle-first budget meter is one figure across containers, read back after a restart; a store that does not answer reads the mode on (REAL redis)
t node scripts/test-settle-first-meter-redis.js
# What a wallet's runs in flight on short-lived payments come to is one figure across server processes; a store that does not answer leaves each process its own (REAL redis, paid boot)
t node scripts/test-short-life-runs-redis.js
# A burst alarm tripped on one container reads burst on another through the shared flag (settle breaker and report guard).
t node scripts/test-alarm-flag-shared-redis.js
# Two servers on one live Redis run one payment sent to both at once exactly once (the outage cases also run offline).
t node scripts/test-replay-store-outage.js
# The counters' skip of a silent store never turns a required replay claim into a per-process one: the store silent, answering again mid-skip, stopped and started (REAL redis behind the suite's own relay).
t node scripts/test-replay-claim-counter-skip.js
# The consumed mark's hold read back from Redis
t node scripts/test-replay-consumed-hold.js

# @step 4: State database (REAL postgres: documents/records/log lines/leases; every migrated store imports its file once and reads the row; loops skip under another holder's lease; idempotency answers and claims shared over REAL redis)
# The journals move to Redis only while its persistence reads on (src/redis-persistence.js);
# the service image starts without append-only, so turn it on first.
node scripts/ci/redis-appendonly.js
t node scripts/test-state-db.js
t node scripts/test-stores-pg.js
# MPP session payments with their channel state on a REAL postgres (every scenario of the offline suite, the restart through a new store instance)
t node scripts/test-mpp-sessions-pg.js
# Form inbox creates on a REAL postgres: the per-owner and server caps hold under concurrent creates from two stores.
t node scripts/test-form-inbox-pg.js
# The purchase records of a credits top-up paid from a wallet on a REAL postgres: one writer per purchase, the conditional move, the sweep's open rows, counts, the totals by billing place and the retention delete, each compared with the memory store.
t node scripts/test-credits-purchase-pg.js
# Seller ads on a REAL postgres: the suites that drive the ads in memory, on the store the server runs on: a mailed refund's code from the mail to the send, disputes, refunds, the switch days.
t node scripts/test-seller-ads-pg.js
# The wind-down on a REAL postgres with two servers on one database: every payment refunded once, a USDC share approved once, a wallet's share booked once, a card monitor's try repeated under its own key, a dispute kept until its monitor can be read.
t node scripts/test-credits-winddown-pg.js
# The Solana activity scans' stored state: one row a wallet, written in chunks under a lease, read one wallet at a time, bounded.
t node scripts/test-solana-activity-store-pg.js
# The stock token swap reader on the database: one replica walks under the lease, a restart resumes from the row, a tick saves nothing over a newer row.
t node scripts/test-stock-swap-reader-pg.js
# Two boots on one state database against a stub chain set: the second reads every EVM scan's state back from Postgres instead of chain history.
t node scripts/test-evm-boot-resume-pg.js
# The backup snapshot outlives the pool's idle-in-transaction limit.
t node scripts/test-backup-snapshot-idle-pg.js
# The sanctions lists' stored copies on the database: the row from pieces, the write-through off the loop on a stalled disk, saves in order.
t node scripts/test-sanctions-store-pg.js
# The boot step drops the retired tollbooth_leads table, logs only its count, never recreates it.
t node scripts/test-leads-purge-pg.js
# Two containers on one schema: the email stores never undo or repeat each other.
t node scripts/test-overlap-stores-pg.js
# A signed email link for a record the other container made works here.
t node scripts/test-email-links-pg.js
# The newsletter with two servers on one database: one confirm email, one copy of an issue each.
t node scripts/test-newsletter-pg.js
# email status row read at module load with the state database; a later boot reports the recorded outcome (Postgres)
t node scripts/test-email-status-boot-pg.js
# A link whose row write cannot land answers unavailable (503), never ok.
t node scripts/test-email-links-outage-pg.js
t node scripts/test-leased-loops.js
# The call log: rows past the retention are deleted in batches under a lease; the pool's statement limit cuts a slow statement and the insert path never throws.
t node scripts/test-analytics-retention.js
# Per-tool reliability: answered over answered plus 5xx, p50/p95 over the same rows, bands not counts, unmeasured below the floor (REAL postgres)
t node scripts/test-tool-reliability-pg.js
# With more than one replica, a database error never lets a singleton (backup, reconcile) run on both.
t node scripts/test-lease-failopen-replicas.js
# A tick whose lease was lost stops before its next send, pull or paid run.
t node scripts/test-lease-fencing-pg.js
# A paid monitor run is claimed on its record; saves merge, never erase.
t node scripts/test-monitor-scheduler-pg.js
t node scripts/test-idempotency-store.js
# The answer kept for a payment whose settlement ended unconfirmed: keyed on the payment, kept to its validBefore (REAL redis TTL).
t node scripts/test-idempotency-unconfirmed.js
# Every store that left the volume: file imported once, rows win, invariant on Postgres.
t node scripts/test-stats-pg.js
t node scripts/test-status-store-pg.js
t node scripts/test-x402-economy-pg.js
# Issued receipts on the database: one table under two loaders, one row per receipt, no other payer's, a refused write lands on retry, swept by age and rows; the audit report reads them
t node scripts/test-audit-report-pg.js
# The receipt log on the database: a close waits for a write in flight and a write that waited adds nothing, two replicas seal one root, a sealed day takes no leaf, one claimer and one saver of a day's root transaction, one transaction from several replicas, the saved bytes after a restart (stub chain, nothing sent)
t node scripts/test-receipt-log-pg.js
t node scripts/test-pow-pg.js
t node scripts/test-memory-pg.js
t node scripts/test-traffic-classifier-pg.js
t node scripts/test-tweet-queue-pg.js
t node scripts/test-x402-index-pg.js
# Two containers, one seller index: pull, newer wins, removals stick.
t node scripts/test-index-replicas-pg.js
# Two copies of one revision written in either order converge on one copy in both containers and the row.
t node scripts/test-index-equal-rev-pg.js
# The persist rebuilds only the origins written since their row (quotes in place, a re-price, a gone route, a removal, a new tool, a quote landing during a persist); a full persist then changes nothing (REAL postgres)
t node scripts/test-index-persist-changed-pg.js
# A crawl cycle over unchanged sellers writes each read time alone (no rebuild, no directory rewrite); a real change still rebuilds; the stamp survives a restart (REAL postgres)
t node scripts/test-index-stamp-only-pg.js
# The index's save and pull yield on time at production scale (5,800 origins, 198k tools).
t node scripts/test-index-persist-slices-pg.js
# A row of tens of megabytes is written and warm-started under a statement limit it outlasts (the one-row fallback)
t node scripts/test-index-large-row-pg.js
# The state database's warm start and pull screen each folded row's request contracts before any lookup (counted)
t node scripts/test-contract-prewarm-pg.js
# A 77k-tool seller is stored as a header and parts
t node scripts/test-index-parts-pg.js
# The boot's warm start at production size (9,881 sellers, about 358k tools, parted rows) never holds the loop past the offload bound; its log reports the hold
t node scripts/test-index-warm-start-turns-pg.js
# The tool directory from the state database
t node scripts/test-index-listings-pg.js
# Sellers' published POST examples, one private bounded record each, read by a second process and null with the store down
t node scripts/test-seller-example-store-pg.js
t node scripts/test-router-calls-pg.js
# The seller activity totals: two servers on one row, a batch sent twice lands once, retention, what the table holds
t node scripts/test-listing-activity-pg.js
# The seller free preview links: a re-check never undoes the owner's change from another server (a result is written, and a week-old failing link deleted, only if the row still holds the link that was judged)
t node scripts/test-seller-free-preview-pg.js
# The request board: two servers on one document, caps across both, the sweep, both erase paths, what the row holds
t node scripts/test-request-board-pg.js
# A re-price outside a crawl reaches the other container; a boot rewrites nothing it read
t node scripts/test-index-reprice-replicas-pg.js
# Index side stores merge per key and fold the other container's changes on the pull
t node scripts/test-index-side-stores-pg.js
t node scripts/test-leaderboard-peer-adopt-pg.js
# Two containers, one chain scan per cadence on the Base, Solana and MPP boards
t node scripts/test-board-scan-once-pg.js
# The other-chain boards keep their reading in the state database and serve it after a restart
t node scripts/test-evm-chain-boards-pg.js
# Two containers, one live rail scan: the real lease lets one scan, the snapshot is saved as a state document and adopted by the other and by a boot
t node scripts/test-revenue-shared-scan-pg.js
# The seller-funding operator switch set on one container applies on the other after one re-read.
t node scripts/test-seller-funding-switch-pg.js
# Two containers, one MPP index: registrations reach the other by its pull, saves merge by origin, a skipped crawl saves nothing.
t node scripts/test-mpp-index-replicas-pg.js
t node scripts/test-x402-removals-pg.js
t node scripts/test-scan-state-version-pg.js
t node scripts/test-revenue-ledger-pg.js
t node scripts/test-revenue-count-pg.js
t node scripts/test-revenue-ledger-enable-pg.js
t node scripts/test-refund-ledger-pg.js
# A Lightning refund waiting on its buyer's claim is owed, never overdue (REAL postgres: ledger and claim store)
t node scripts/test-refunds-overdue-lightning-pg.js
t node scripts/test-ledger-retention-pg.js
# The payment refusal record on REAL postgres: repeats from two processes add to one row, the payer only as verified, a flood held to the day's cap, the operator filters, retention.
t node scripts/test-payment-refusals-pg.js
# The sanctions events journal in REAL redis: a failed row write keeps its entry held (no replay takes it) until a later write lands it, then removes it.
t node scripts/test-sanctions-journal-redis-pg.js
# A resend's void lands now or not at all: a debt whose buyer never retries stays owed after a store outage (real Postgres behind a relay)
t node scripts/test-resend-void-pg.js
# A payment cut at its settle deadline, landed and booked owed, then sent again: served the kept answer with its debt void and its evidence marked, the sale booked once on its real rail and wire, one served call; another call keeps the 402 (REAL postgres; redis when set)
t node scripts/test-settle-deadlines-pg.js
# Data requests by wallet: only on a request the wallet signed (EIP-191, Ed25519, SEP-53); erase and export on a real Postgres, ledgers kept, the first-call grant kept under a keyed hash
t node scripts/test-subject-wallet.js
t node scripts/test-sales-ledger-pg.js
# A receipt check on one container finds a sale another just recorded.
t node scripts/test-sale-lookup-crosscontainer-pg.js
# Two containers attesting one sale write one attestation.
t node scripts/test-attest-crosscontainer-pg.js
# A lookup made while its sale's write is queued waits for the write.
t node scripts/test-attest-queued-sale-pg.js
# A2A tasks across two replicas: one payment takes a waiting task, its input leaves with it, no row reaches the backup (REAL postgres).
t node scripts/test-a2a-store-pg.js
# A paid A2A call that ends badly, six at once on the real server, from a wallet and a credits key: every charge has its answer or its debt, a killed process included (REAL postgres).
t node scripts/test-a2a-money-paths-pg.js
# A paid A2A task and the message that paid for it last their 30 minutes, whatever the header and the number of tasks (REAL postgres).
t node scripts/test-a2a-retention-pg.js
# One settlement, one sale in the database writer, the mirror and the operator script (REAL postgres).
t node scripts/test-sale-repeats-pg.js
# The operator routes for the same correction, on a ledger file and on the database (REAL postgres).
t node scripts/test-sale-repeats-routes.js
# Repeat sales moved out of Postgres stay out after a restart: the boot reconcile from the ledger file skips rows in sales_repeats, for the operator route and scripts/sale-repeats.js --pg --apply alike (REAL Postgres)
t node scripts/test-sale-repeats-restart.js
# Buy, then attest the receipt's transaction at once, on a paid boot.
t node scripts/test-attest-after-buy-pg.js
# The gateway response cache is shared across replicas (needs this lane's Redis).
t node scripts/test-prompt-cache-shared.js
t node scripts/test-ledger-dead-letter-pg.js
# The journals in REAL redis: claimed once across containers, a lapsed lease recovered,
# local disk (and the "local" word) when redis is away; card finals keep one outcome.
t node scripts/test-ledger-journal-redis-pg.js
# One drainer at a time, and every claimed entry leased: each guard on its own.
t node scripts/test-ledger-journal-claim-redis.js
# The persistence gate on REAL redis: append-only off holds an entry on local disk (the word local); on sends the next to Redis.
t node scripts/test-ledger-journal-persistence-gate.js
# A push debt replayed from another container's dead-letter never undoes that push's void.
t node scripts/test-tempo-push-void-crosscontainer-pg.js
t node scripts/test-mcp-tasks-pg.js
t node scripts/test-hangup-forgiveness-pg.js
# The forgiveness budget holds across replicas: one reservation script over every window on REAL redis (needs this lane's Redis).
t node scripts/test-hangup-forgiveness-redis.js
# First-call allowance: a new wallet's first eligible call is served and its settle skipped, inside the per-wallet, per-address and daily caps claimed on REAL redis; nothing booked
t node scripts/test-first-call-allowance.js
# The allowance's settle skip is keyed by the payment (network, payer, nonce), never by finding the request: a moved adapter path still skips a granted 200 (REAL redis, in-process).
t node scripts/test-first-call-allowance-hook.js
# Link agent identity as an allowance perk: intake takes only a PrivateToken Authorization while the switch is on; real-crypto tokens verified; a verified unspent token claims its own per-address count on REAL redis, everything else falls back (in-process).
t node scripts/test-link-identity.js
# First-call allowance log lines: a salted payer hash and the list price on a grant, refusal counts per day (offline)
t node scripts/test-first-call-allowance-log.js
# The grant's record on Postgres keeps the claim time, so a paid call booked while a slow free call ran reads as a return (REAL redis + postgres, in-process).
t node scripts/test-first-call-allowance-record-pg.js
t node scripts/test-external-spend-guard-pg.js
# The Robinhood order's since on REAL postgres: a fresh process keeps the robinhoodSettler clock, one that finds the facilitator first resets it.
t node scripts/test-robinhood-settler-pg.js
# The per-payer unsettled ceiling holds across replicas: one reservation script on REAL redis (needs this lane's Redis).
t node scripts/test-external-spend-guard-redis.js
t node scripts/test-seller-loss-guard-redis.js
# The Base unproven lane's per-seller daily cap is one window across two replicas on one Redis: racing reservations grant exactly the cap.
t node scripts/test-base-unproven-cap-redis.js
# A free (proof-of-work or trial) call drops any payment header riding on it before the handler: a forged header naming our wallet keeps the call on the outside lane of the failure
t node scripts/test-free-call-payment-headers.js
t node scripts/test-mpp-subscriptions-pg.js
t node scripts/test-decide-ledger-pg.js
# A paid step is never turned into a 500 by a later ledger failure; writes after a spend survive an exit.
t node scripts/test-decide-ledger-failures-pg.js
t node scripts/test-credits-pg.js
# Two credits balances combined into one on real Postgres: one transaction over both rows, a double press, opposite requests, a racing call, a write that fails half way
t node scripts/test-credits-combine-pg.js
t node scripts/test-credits-approvals-pg.js
# A refund, dispute, fraud warning or paid top-up that lands while its balance is combined or given a new key reaches the balance the payment is on now (real Postgres)
t node scripts/test-credits-moved-payment-pg.js
# A refund, dispute or paid purchase whose credits write the database refuses is answered 503 by the real webhook handler and applied once when sent again
t node scripts/test-credits-webhook-resend-pg.js
# A credits job whose process dies mid-debit: its hold is ended before the page is worded, or the debit is read by its run key and owed (real Postgres, child process killed)
t node scripts/test-credits-jobs-pg.js
# An owed credits debt is repaid to its key once (two processes at once, a crash between the writes), and a finished run's result is taken down at once: file store and real Postgres
t node scripts/test-credits-operator-actions-pg.js
# The Lightning invoice table on real Postgres: three containers racing one preimage, exactly one claim wins every round.
t node scripts/test-lightning-invoices-pg.js
# The Lightning wallet as a separate service, on a booted paid server and REAL postgres: invoices minted by the service and paid; a paid proof from a blocked region held (451, listed for the operator, never claimed, owed or planned for a refund); the service unreachable drops only the Lightning option and reads unavailable
t node scripts/test-lightning-wallet-service-pg.js
t node scripts/test-child-safety-events-pg.js
# A wallet marked reported on one replica is refused on another within its re-read of the table; a failed boot read is retried (REAL postgres).
t node scripts/test-child-safety-block-replicas-pg.js
# A retried settle books what the first one took; another container's sweep leaves a live hold.
t node scripts/test-credits-failures-pg.js
# Erasure on request reaches the rows: alert, follow-up and subscription documents, credit keys and the card failure counter; a dry run writes nothing.
t node scripts/test-erase-subject-pg.js
t node scripts/test-human-checkout-pg.js
# A report made is never refunded or regenerated over a database failure; a refund is recorded first.
t node scripts/test-human-checkout-failures-pg.js
# Another container never takes over a claim whose owner still beats, nor refunds one marked generated.
t node scripts/test-human-checkout-crosscontainer-pg.js
# A paid subscription recorded while the database is away survives a true restart (the next container lands it by its boot replay); reload shows another container's.
t node scripts/test-stripe-subscriptions-pg.js
# A report read that fails answers a fixed message; the driver's text goes to the log.
t node scripts/test-session-read-error-pg.js
t node scripts/test-wish-pg.js
t node scripts/test-wish-day-key-pg.js
# A first load that failed is retried until it lands; DDL from two boots never races;
# a failed write is kept and retried; a stats batch whose COMMIT reply was lost counts once.
t node scripts/test-store-boot-blip-pg.js
t node scripts/test-store-retry-recovery-pg.js
t node scripts/test-json-document-outage-pg.js
# Seller reputation on the state database: the record written in pieces and read back whole, a pass under another holder's lease skipped (the replica reads the row), two processes' delivery outcomes merged in one row.
t node scripts/test-seller-reputation-pg.js
# An import that timed out is a failed load (retried), never an empty store.
t node scripts/test-json-document-import-fail-pg.js
t node scripts/test-store-import-fail-pg.js
# A first boot's imports share two slots: no connect timeouts, serving reads not starved.
t node scripts/test-state-db-import-congestion-pg.js
# A blocked event loop is not a hung database: queries in flight across a block answer; schema-lock waiters hold no connection.
t node scripts/test-state-db-stall-timeout-pg.js
t node scripts/test-store-ddl-race-pg.js
t node scripts/test-store-write-retry-pg.js
t node scripts/test-stats-ack-loss-pg.js
# The nightly backup stages every state table and the restore brings one back.
t node scripts/test-backup-state.js
t node scripts/test-backup-no-volume-pg.js
t node scripts/test-backup-stage-concurrent-pg.js
# The monthly restore drill end to end: a REAL database's night restored into a throwaway cluster the job starts (initdb), each table held to the manifest's row count, a tampered count or schema object fails it, the restore role has no superuser rights
t node scripts/test-backup-vault-pg.js
t node scripts/test-state-roundtrip-pg.js
t node scripts/test-state-migration-verify-pg.js
t node scripts/test-state-ledger-checksum-pg.js
t node scripts/test-state-export-pg.js
# The server through a Postgres outage and back, a burst, a clean drain; two processes on one schema.
t node scripts/test-state-db-resilience.js
t node scripts/test-status-read-why.js
t node scripts/test-surface-memo-partial-pg.js
t node scripts/test-index-unloaded-503-pg.js
t node scripts/test-state-db-overlap.js
# The file/memory half runs without the database; the Postgres half with it.
t node scripts/test-json-document.js
# The referral book as a head row and one row per entry: the old whole-book document folded once, a write the size of its entry, two processes losing no write under the row lock.
t node scripts/test-referral-book-pg.js
# web.answer share=true: the page is written only on a settled 200; hostile answers render inert; noindex, 404/410 (paid boot, stub facilitator + stub answer upstream); the
t node scripts/test-answer-share.js

# @step 5: Offline suites (5 scripts, one process each)
# Marketplace external-seller provenance (F09 — every external result marked untrustedContent + response-level flag; semantic-injection bypass regression — offline)
t node scripts/test-marketplace-provenance.js
# programmatic report pages (offline)
t node scripts/test-programmatic-pages.js
t node scripts/test-edgar-summary.js
# Programmatic page gate wait (a queued EDGAR build cannot hang a crawler; abandoned waiters freed — offline)
t node scripts/test-programmatic-gate-wait.js
# Seller registration conversion/churn table (first_seen immutable, last_settled_seen sticky — offline)
t node scripts/test-seller-registrations.js

# @step 6: Offline suites (61 scripts, one process each)
# Composite-spend guard (research/dossier upstream-drain protection)
t node scripts/test-composite-guard.js
t node scripts/test-seller-loss-guard.js
t node scripts/test-run-time-note.js
t node scripts/test-async-jobs.js
# A job or task keeps its route's largest answer (a video or an image); a paid result it cannot keep names its refund
t node scripts/test-job-result-ceiling.js
# Through the CDN proxy: a paid call to a route that outlasts its wait runs as a job (a 202-following SDK) or is refused before any gate; LLM and image waits end inside the bound;
t node scripts/test-cdn-sync-window.js
# A paid call to a slow route without Prefer
t node scripts/test-slow-sync-window.js
# A file job store's boot sweep fails other boots' running jobs, so each server takes its own directory
t node scripts/test-task-store-isolation.js
# A settled async-job 200 whose body is lost is booked as owed, and the job says only what was done (offline)
t node scripts/test-async-jobs-body-loss.js
# Slow routes advertise their duration and async advice; job progress (queued/running/stage/ETA), sinks keyed in-process only, throttled writes, terminal records never updated (offline)
t node scripts/test-job-progress.js
# A settle failure's PAYMENT-RESPONSE carries a code and a fixed message, never the facilitator's raw text (paid-mode boot vs stub facilitator - offline)
t node scripts/test-settle-failure-header.js
# One payment_settled per settlement, from the one place a settlement becomes final
t node scripts/test-settlement-event.js
# x402-market-pulse supply-mix per-seller tool cap
t node scripts/test-ecosystem-supply.js
# The market pulse's supply picture builds and rebuilds in slices at production scale.
t node scripts/test-market-pulse-slices.js
# "Cache hygiene (M5 — Attack III: paid responses no-store, free discovery stays cacheable)"
t node scripts/test-cache-hygiene.js
t node scripts/test-cache-keys.js
# "SOR external leg for MPP sellers on Tempo (catalog from the verified MPP index, asset pin, live-quote cap, proven-seller gate fail-closed, chain mapping — offline)"
t node scripts/test-tempo-router.js
# MPP request bodies shaped from the seller's llms.txt example (bounded parse, lossless url/query/id cases only; x402 bodies untouched)
t node scripts/test-mpp-input-examples.js
# The same shaping driven through the index, the Tempo catalog, the resolver's candidate builders, route-execute and the MPP payer to a stub seller
t node scripts/test-mpp-example-wiring.js
# Tempo paid-leg errors: unused only on chain proof past the credential's validBefore; possibly-paid failures booked as before; pre-payment failures fall through
t node scripts/test-tempo-refusal-proof.js
t node scripts/test-sor-resolver-scope.js
# Seller sweep: the judgement half (grades a paid answer against the seller's OWN declared contract). The paying half is dispatch-only and never runs here.
t node scripts/test-seller-verify.js
# Seller succession: a seller moving to a permanent domain keeps their listing age, and the claim can never retire or edit the predecessor
t node scripts/test-seller-succession.js
# Operator removal of one seller origin: exact match, persisted, every discovery write refuses it, register answers 410
t node scripts/test-seller-remove.js
t node scripts/test-seller-first-use.js
t node scripts/test-seller-check-stock-client.js
t node scripts/test-seller-live-check.js
# Operator removal of one seller route: refused when declared or answering a live 402, removed when undeclared and dead
t node scripts/test-operator-route-remove.js
t node scripts/test-third-party-routes.js
t node scripts/test-nc-sales-tax.js
t node scripts/test-us-zip-state.js
# A sale's buyer country and region: the CDN's headers only on a proven request, the billing address on card and credits sales, no public reader
t node scripts/test-buyer-location.js
# The operator's EU and UK VAT report: card and wallet sales by buyer country and quarter, the tax inside the gross, what is left out
t node scripts/test-vat-report.js
# Child-safety events: a provider refusal naming minors writes one private row (a violence refusal writes none), no media kept, the word, reported blocks the wallet, the prune, /terms
t node scripts/test-child-safety-events.js
# A provider refusal that names minors writes its private row whether the paid call is answered in the request or run as a job, with the buyer's own address; another category writes none (paid boot, stub facilitator and image upstream)
t node scripts/test-child-safety-async.js
# A skill pack step's provider refusal that names minors writes one row whether the pack is refused or answers in part; an ordinary refusal writes none
t node scripts/test-pack-child-safety.js
t node scripts/test-evidence-watch.js
# Two surfaces that told a consumer something false (paging base, find-miss wish)
t node scripts/test-index-paging-and-find-bridge.js
t node scripts/test-index-paging-contract.js
# A negative answer must be a fact about its subject
t node scripts/test-negative-answer-honesty.js
# A source that answers 200 without its data is an uncharged 502, and a true 'none' is still answered
t node scripts/test-source-field.js
# What the pack sweep excuses and what it must never excuse - both edges, because a classifier that excuses too much stops being able to fail
t node scripts/test-pack-classifier.js
# Sanctions screening: a MISS must never read as a clearance, and a list that failed to load must refuse rather than answer 'no match'
t node scripts/test-sanctions.js
# The router must never sign a payment to a sanctioned payee - and must NOT stop paying everyone when the list fails to load
t node scripts/test-router-sanctions.js
# Sanctions tools keep the held list when a download shrinks past half (offline)
t node scripts/test-sanctions-shrink-guard.js
# Paid seller verification: an allowlisted projection, a manifest that states the limit of the claim, and a workflow that never holds bucket credentials
t node scripts/test-seller-verification.js
# Delivery-failure memory: a seller whose PAID call 5xx'd with no receipt (or never answered) stops being ranked and stops being labelled callable, until a call to it succeeds
t node scripts/test-seller-delivery-memory.js
# Refusal and delivery memos reach the other replica through the shared store
t node scripts/test-seller-memo-shared.js
# Re-registration cooldowns per origin hold across replicas (shared store)
t node scripts/test-register-cooldown-shared.js
# "External spend guard (per-payer debt ceiling: an UNSETTLED upstream spend keeps counting, so verify-then-fail-to-settle cannot drain the wallet — offline)"
t node scripts/test-external-spend-guard.js
# Two processes on one wallet-ledger file stay under one chain ceiling (no state database)
t node scripts/test-external-spend-guard-file-procs.js
# H-01/H-03: one halt reaches every signing path; the daily ceiling survives a restart
t node scripts/test-signing-halt.js
# A paid seller's rejection is logged with its reason, and none of their body reaches our buyer (source assertions, offline)
t node scripts/test-buyer-rejection-diagnostics.js
# A paid request with no answer keeps its hold and ends the request
t node scripts/test-router-paid-outcomes.js
# The upstream buyer attaches one x402 payment-identifier id per purchase, resends a lost answer under it, and refuses a requirement it cannot fill before signing
t node scripts/test-payment-identifier-buyer.js
# Seller-written and caller-chosen bodies are read as capped streams: reading stops at the cap instead of buffering the whole body first (offline, pull-counted streams)
t node scripts/test-capped-body-reads.js
# Hidden page content (comments, display:none, white-on-white, zero-width text) is reported by every HTML-to-text tool and quoted when it reads as an instruction to an AI; the
t node scripts/test-hidden-content.js
# HTML parsing runs in the worker pool: the main thread stays available during a slow parse, a parse past the limit is stopped with a 503 and the pool recovers, a full queue is a
t node scripts/test-html-pool.js
# Worker pool queues shared fairly by caller (Office, image, HTML, PDF: own excess refused, a newcomer admitted over the bound - offline, stand-in worker)
t node scripts/test-pool-fairness.js
# Live data carries the time it was read: every listed live tool publishes and answers fetchedAt, kept data keeps its original read time with an Age header, a deterministic tool answers none
t node scripts/test-live-read-time.js
# A kit that keeps reads under a TTL reports them with noteSourceRead (or is exempt with the reason its cache holds no answer data)
t node scripts/test-read-time-kit-caches.js
