# Agent402.Tools: project map for Claude Code

Agent402.Tools is an **open-source, self-hostable x402 + MCP server**: 500+ web tools an AI
agent can call and pay for per request (USDC via x402, MPP, card, or free via
proof-of-work). It also ships `agent402-tollbooth` (pay-per-crawl for site owners) and
`agent402-client` (a buyer SDK). Hosted at https://agent402.tools. Maintained by Havok Holdings
LLC: credit the entity, never a personal name.

> This file is a technical map. Do **not** put conversation content, personal info, secrets,
> costs, margins, vendor rates, wallet balances, third-party seller names or strategy in any
> committed file. Private operational detail lives in `CLAUDE.local.md` (gitignored).

## Repository map
- `src/server.js`: Express app. Builds `CATALOG` (route -> tool def), mounts free routes, the
  payment gates (x402, MPP/Tempo, Stripe, credits), the PoW gate, stats, and every tool route.
- `src/tools/`: the tool kits. Add tools here.
- `src/payments.js`: x402 v2 middleware (multi-chain accepts, facilitator clients, Bazaar
  discovery extension, boot `/supported` guard).
- `src/pow.js`: proof-of-work tier. `WALLET_ONLY_SLUGS` = tools with no free tier.
- `src/mcp-http.js`: hosted MCP connector at `/mcp` (dotted tool names: `catalog.search`,
  `catalog.find`, `catalog.call`, `payment.info`, `server.describe`, `sellers.list`,
  `demand.request`, the flagships `pdf.markdown`, `macro.series`, `weather.current`, `browser.render`,
  `audio.transcribe`, `memory.*`). Old snake names, and the former flagships `web.search`, `web.news`
  and `web.answer`, remain CallTool aliases only.
- `src/mcp-oauth.js`, `src/mcp-oauth-page.js`: connector sign-in (OAuth 2.1, off unless `MCP_OAUTH=on` and
  credits on sale): an app pays for tool calls from one credits key under a daily cap (`.claude/rules/mcp.md`).
- `src/credits-jobs.js`: long tools paid from credits on the connector, as a job with a private link (`.claude/rules/mcp.md`).
- `src/claude-directory.js`: the directory connector at `/mcp/claude` (signed in like `/mcp/credits`): a named allowlist of
  cleared tools held to the connector directory's policy, its search and credits.balance; unlisted on /start and
  /llms.txt; its docs page is `src/claude-directory-page.js` (`/connectors/claude`, noindex) (`.claude/rules/mcp.md`). `src/credits-description.js`: catalog text as a signed-in app reads it (no wallet pay wording).
- `src/mcp-mpp.js`, `src/mcp-tasks.js`, `src/mcp-skills.js`, `src/mcp-x402.js`, `src/mcp-x402-routes.js`:
  connector payments, long calls as tasks, skill packs, the x402 MCP codec and the internal x402 twins of
  flagships (both wired to `/mcp` through `x402Loopback`, off in FREE_MODE; see `.claude/rules/mcp.md`).
- `src/a2a-http.js` (`src/a2a-switch.js`, `src/a2a-store.js`): the A2A 1.0 endpoint at `/a2a`, off unless `A2A_ENDPOINT=on`; it
  sells through the connector's loopback (`.claude/rules/mcp.md`).
- `src/lightning-*.js`, `src/l402.js`, `src/x402-lnbtc.js`, `src/mpp-lightning.js`: the Lightning rail and
  its wires (MPP `lightning`, L402, x402 `lnbtc`), off unless every switch in `src/lightning-config.js`
  is set (`.claude/rules/payments.md`).
- `src/mpp-shim.js`, `src/mpp-tempo.js`, `src/mpp-stripe.js`, `src/mpp-subscriptions.js`: MPP
  wire support. x402 keeps sole settlement authority on the evm path; the shim only translates.
- `src/receipt-post-quantum.js`: a second, post-quantum signature on the receipts this server keeps (off
  unless `RECEIPT_PQ_SIGNING_KEY`; never in a header; `.claude/rules/payments.md`).
- `src/receipt-log.js` (`src/receipt-log-tree.js`, `-store.js`, `-publish.js`, `-chain.js`, `-page.js`, `-wiring.js`,
  `-switch.js`, `-legal.js`): the receipt log, off unless `RECEIPT_LOG=on` (with a receipt key, never in FREE_MODE): every signed
  receipt's hash joins its UTC day's tree and each finished day is sealed with one root, served at `/receipt-log`,
  `/api/receipt-log` and, for a receipt's own proof, `POST /api/receipt-log/proof`. The server holds no key for it and
  sends no transaction: the daily job `scripts/receipt-log-publish-job.js` (`.github/workflows/receipt-log-publish.yml`)
  copies each root to the `receipt-log-data` branch and, with its own switch, to Base (`.claude/rules/payments.md`).
- `src/rail-watch.js`: every routing facilitator's `/supported` read on a bounded schedule for the life of the process
  (`X402_RAIL_WATCH_MS`, default 600000, `off` disables; `X402_RAIL_WATCH_MAX_READS_PER_HOUR`, default 6): a configured
  rail one lists rejoins the offer (`restoreRail`), an offered rail none confirms leaves it (`dropRail`, `src/payments.js`),
  a round nobody answers changes nothing; word `railWatch` on `/api/gateway-status` (`.claude/rules/payments.md`).
- `src/rail-validity.js`, `src/run-window-ceiling.js`, `src/connector-run-limits.js`, `src/run-limits.js`: a paid run
  ends inside its payment's life and its caller's wait. A short-lived x402 payment (Solana: what its blockhash has left, read by `src/svm-blockhash-life.js`, else a figure under the chain's 150 blocks counted from arrival;
  Algorand: its lastValid round) presents its expiry as the run's window, and one that cannot cover the route's
  fixed run plus settlement is answered the route's own 402 (`payment_expires_before_run`) before the handler,
  uncharged and counted by nobody; a Tempo pull transaction's `validBefore` is read the same way in the Tempo
  gate. The connector's replay names its deadline (`X-Agent402-Via-Deadline`, beside a genuine marker only).
  The dispatcher runs a handler with a presented window under a run's ceiling at it (none otherwise, so a
  direct EVM call is unchanged). A payment's expiry binds only while its money is still to be taken:
  `paymentExpiryBinds` (`src/settle-first.js`) is the one answer every reader of it asks, and a payment settled first,
  its free resend or one final before the handler meets no expiry rule; a caller's own deadline
  (`presentRunWindow(..., { caller: true })`) stands either way. Every paid route whose run can pass the connector's wait is a long call,
  window bound, or held to a run limit inside it (`scripts/test-connector-run-limits.js`); the loopback
  dispatcher's waits are derived from the task run bound (`AGENT402_MCP_TASK_RUN_MS`, default 360 s) plus
  the credits jobs' extra and a margin.
- `src/svm-structure-check.js`: reads whether a Solana payment's transaction can pay the route, before verify
  (off unless `SVM_STRUCTURE_CHECK` is `observe` or `refuse`; `.claude/rules/payments.md`).
- `src/offer-signing.js`: signed offers (a JWS in the `signedOffer` body field of a 402 that carries
  PAYMENT-REQUIRED, one digest per accept; keys as a JWK Set and a did:web document; off unless
  `OFFER_SIGNING_KEY`; a second ML-DSA-65 signature in `signedOfferPostQuantum`, body only, off unless
  `OFFER_PQ_SIGNING_KEY`; `.claude/rules/payments.md`).
- `src/mpp-sessions.js`, `src/mpp-session-store.js`: MPP session payments (`tempo` `session`: a
  deposit in a channel, a signed voucher per call, settled in aggregate; off unless
  `TEMPO_SESSION_OPERATOR_KEY`; a call is held before the route and kept only on a final 200, the answer the sale booking books (`isBookedAnswer`, `src/chargeable-answer.js`);
  `.claude/rules/payments.md`).
- `src/credits.js`: prepaid card credits (hold at authorize, debit on a final success, the answers x402 settles: `src/chargeable-answer.js`).
- `src/credits-coverage.js`: what a credits pack covers, the /credits picker and a balance as calls left,
  counted from listed, credits-paid, fixed-price tools (`.claude/rules/payments.md`).
- `src/human-checkout.js`, `src/stripe-subscriptions.js`, `src/monitor-scheduler.js`: card
  report products and recurring monitors.
- `src/seller-reputation.js` (`/api/reputation`): outside sellers' reputation from our own crawl
  and the router's own paid calls; never a payment, buyer or settlement count. A seller whose origin
  serves the digest of its secret at `/.well-known/agent402-owner` reads its own paid detail free at
  `/api/reputation/owner` (`src/seller-owner-proof.js`, read like the succession markers).
  The same proof opens a listing's activity (`src/listing-activity.js`: shown, opened, bought through us, per seller and day; display only, never read by ranking or the router).
  The request board (`src/request-board.js`, routes in `src/request-board-routes.js`, every word in `src/request-board-copy.js`) is off until `REQUEST_BOARD=on`; `REQUEST_BOARD_BUY` and `REQUEST_BOARD_OFFERS` each need it. Buyers that paid before post fixed fields, listed sellers answer with one of their own listed tools under the same owner proof. Display only: no ranking, router or reputation module may import it (`scripts/test-request-board-no-ranking.js`); posted text is a stranger's and is returned labeled as data; we hold no money between the two.
- `src/seller-eye.js`: each seller's `?seller=` record against the documents the crawl holds (`sellerEyeEvidence`, no seller request), sliced on the shared turn; counts on `/__operator/seller-eye.json`, word `sellerEye` (`SELLER_EYE=off`, `SELLER_EYE_RULES_OFF`).
- `src/seller-free-preview.js` (+ `-copy.js`: the switch, bounds and every word; `-scan.js`: what the check reads in a body, the whole body up to 64 KB with no regular expression, under a 50 ms budget): a seller's free preview link, off unless
  `SELLER_FREE_PREVIEW=on`. A listed seller that presents its owner proof names one https address on its own host in
  `POST /api/index/register` (`freePreview`: the host and exactly one word from a fixed list such as `/sample`, never free text; null removes it); it is checked through
  the guarded probe (200, no payment request in status, headers or body, no redirect or refresh, plain UTF-8 content only (text, JSON,
  markdown or HTML with no script, event handler, frame or form), 5 s, 64 KB, nothing kept), again when its listing is read again, and shown only as a
  labeled link marked `untrusted: true` on the surfaces that show one seller's rows (`.claude/rules/index-router.md`).
  Never fetched for a buyer, and no scan is complete, so every label says only that the seller says it is a free preview, that we saw no payment request we recognize when we looked, and that we cannot tell whether it is free or safe; a failing link, or one not passed for 3 days, is hidden and the seller stays listed. Display only: no ranking, router, reputation or level module imports it, and the field is added
  to rows already ranked (`scripts/test-seller-free-preview.js`). Its store is one document (`SELLER_FREE_PREVIEW_FILE`).
- `src/find.js` (`/api/find`, the one ranking every search surface reads: words joined with meaning, `src/find-meaning.js`), `src/discovery.js` (`/.well-known/x402`, `/api/reliability`),
  `src/x402-index.js` (crawled seller index), `src/dispatch-eligibility.js` (router labels).
  Submissions, parts, tool cap and the paywall probe: `.claude/rules/index-router.md`.
- `src/seller-validate.js` (`POST /api/index/validate`: a pasted manifest, OpenAPI document or 402 answer read with
  the registration's readers, nothing fetched or listed), `src/seller-live-check.js` (`POST /api/index/check`: the
  same check on what the origin serves now, listing nothing), `src/reserved-hosts.js` (placeholder hosts a register
  route refuses before any read), `src/owner-listing-choice.js` + `src/owner-choice-apply.js`
  (`POST /api/index/owner-choice`: the word an origin serves at `/.well-known/agent402-removal.txt` removes its
  listing or keeps it listed and not bought by the router; `.claude/rules/index-router.md`).
- `src/tools/route-execute.js`: route-and-execute, buys from proven external sellers per chain
  (`src/x402-buyer.js`, `src/solana-buyer.js` whose external leg runs under `SOR_SVM_BUDGET_MS`,
  inside a recent blockhash's life, `src/tempo-buyer.js`, `src/algorand-sellers.js`).
- `src/referral-gate.js` (the gate), `src/referral-settle.js` (facilitator client),
  `src/referral-chain.js` (chain reads), `src/referral-proof.js` (the receipt rule),
  `src/referral-book.js` (the settlement book and its sweep), `src/referral-answers.js` (answers
  kept for a re-sent payment), `src/referral-run.js` (route hints inside a referral run),
  `src/run-ceiling.js` (a run's ceiling on upstream waits): referral copies of allowlisted paid
  routes under `/ref/<slug>` (own gate; off unless all eight required settings are set:
  `REFERRAL_PAY_TO`, `REFERRAL_FACILITATOR_URL`, `REFERRAL_SIGNER_KEY`, `REFERRAL_SLUGS`,
  `REFERRAL_SETUP_URL`, `REFERRAL_COMMISSION_BPS`, `REFERRAL_MERCHANT_ID` and
  `REFERRAL_PAYOUT_ADDRESS`; `.claude/rules/payments.md`).
- `src/child-safety-events.js` (`/__operator/child-safety-events.json`): private events from provider
  refusals that name minors and from abuse reports, kept a year, never media; `childSafetyReport` (operator-only on
  `/api/gateway-status`, like `unclaimedReport`) reads pending or due until the operator marks each one, and reported blocks the wallet
  (`src/wallet-blocklist-extra.js`, read beside `WALLET_BLOCKLIST`).
- `src/refund-ledger.js` + `scripts/refund-run.js`: charged-but-failed is recorded as a debt and
  repaid only after on-chain proof (`src/payment-verify.js`).
- `src/settle-first.js`, `src/settle-first-body.js`, `src/settle-first-meter.js`,
  `src/settle-first-copy.js`: the runs whose payment settles before their upstream work (the settle
  point, the budget meter, the per-request state, the owed class, the failure body and the copy).
- `src/state-db.js`, `src/json-document.js`: the state database (Postgres) and the whole-file JSON
  store API; leases, store readiness and large rows in `.claude/rules/ops.md`.
- `src/backup.js` (the nightly offsite backup: uploads only, never deletes; retention is the bucket's
  lifecycle rule; each complete night ends with its manifest), `scripts/backup-vault.js` +
  `services/backup-vault/` (its own Railway cron service: copies each complete night into a vault bucket
  the server can only read, restores the newest into a throwaway Postgres monthly; the backup word
  reads `unproven` when either is not current; `.claude/rules/ops.md`). `src/s3-wire.js` is the one SigV4
  signer and bucket request, shared by the backup and by `src/idempotency-durable.js` (an encrypted copy
  of a large kept answer in a bucket of its own, never a backup's; `.claude/rules/payments.md`).
- `src/evm-log-ranges.js`: the block range of one `eth_getLogs` call on the keyed RPC lane: at most 10,000
  blocks, counted inclusively (`GETLOGS_MAX_BLOCKS`). A wider read is paged in order under a budget of calls
  its call site names, and a budget that ends first answers `notFullyRead` (`readLogsRanged`, `planLogRanges`);
  a scanner with its own paging takes its widest range from `logSpanBlocks`. The bound is the keyed lane's:
  `laneLogBlocks(lanes, own)` holds a read to it only when its lanes include the keyed one, and another
  lane keeps the width it had. A new file that sends `eth_getLogs` is listed with its range rule in
  `scripts/test-evm-logs-rpc.js`. `src/evm-address-transfers.js` is the keyed lane's read of one token's
  transfers by sender and recipient over any block range (`readAddressTransfers`: paged under a page cap
  and the caller's call budget, `complete` only when every page was answered and every transfer is one the
  filter asked for; the seller-funding history read uses it, with the last blocks before the head read by logs).
- `src/price-webhooks.js` (a signed POST when a watched list price changes: a registrant holds at
  most `PRICE_WEBHOOK_MAX_PER_PAYER`, a subscription lasts `PRICE_WEBHOOK_LIFETIME_DAYS` and is
  kept only when its call settles; `.claude/rules/cdn.md`),
  `src/router-benchmarks.js` (`/api/router-benchmarks`, aggregates over the reputation records),
  `src/speech-additions.js` (named speech and transcription models, each gated on its cost row),
  `src/speech-live-voices.js` (the upstream's live speech model and voice list: a bounded hourly read
  that fails open to the voice tables), `src/report-synth-model.js` (the report kits' synthesis
  model, the newer one only with its own cost row),
  `src/feature-flags.js` (runtime switches: a flag provider, then the variable, then the default).
- `src/x-reply-watch.js` (`/__operator/x-replies.json`, off unless `X_REPLY_WATCH=on`, never in FREE_MODE: once a day
  the replies to our own X posts, read by conversation on the full-archive search through the X data kit's read and
  ceilings, a run's own spend bound `X_REPLY_WATCH_MAX_USD` (default 2); problem and question rows kept for the
  operator `X_REPLY_WATCH_KEEP_DAYS` (at most 2, default 2; the hourly prune removes a row within 48 hours of the read); never posts and never opens an issue; `X_REPLY_WATCH_HANDLE`,
  `X_REPLY_WATCH_SEARCH` (`recent` for the 7-day search), `X_REPLY_WATCH_LOOKBACK_DAYS`, `X_REPLY_WATCH_FILE`).
- `src/coin-alerts.js` (one signed POST when a coin's price crosses a level; a second store of
  `src/price-webhooks.js` with one shared price read; `.claude/rules/cdn.md`).
- `src/policy-alerts.js` + `src/tools/policy-alert-kit.js` (`policy-alert`: a signed POST when a watched policy field
  on a site changes, read daily for 30 days through policy-finder; a third store of `src/price-webhooks.js`;
  `POLICY_ALERT_MAX`, `POLICY_ALERTS_FILE`; `.claude/rules/cdn.md`).
- `src/returning-wallet.js` (a lower x402 EVM `exact` quote for the wallet a request names in
  `X-Agent402-Wallet` and proves in `X-Agent402-Wallet-Proof`, off unless `RETURNING_WALLET_PRICE=on`;
  an unproven hint is never read; the price is decided again from the payment's signer;
  `.claude/rules/payments.md`).
- `src/cheaper-retry.js` (a cheaper retry of a regenerated clip, off unless `CHEAPER_RETRY=on`: a signed single-use
  token bound to the x402 EVM exact payer and the served input, quoted under list above worst-case cost;
  `.claude/rules/payments.md`), `src/tools/video-join-kit.js` (`video-join`: clips joined by stream copy with no
  video decoder, optional voiceover and captions; `.claude/rules/media.md`).
- `src/seller-ads.js` (seller ads, off unless `SELLER_ADS=on`: an outside seller buys one labeled ad for its own service by
  card, at most `SELLER_ADS_MAX` (5) at once, `SELLER_ADS_FILE` without a state database; a paid ad waits until the
  operator has read it and starts on approval, unless `SELLER_ADS_REVIEW=off` starts it at its payment; only a decline or
  3 days unread makes a waiting ad's price owed back, no refund is sent but by the operator's `refund-approve`, and `sellerAdReview` on the operator view of `/api/gateway-status` says when one waits; checks in
  `src/seller-ads-rules.js`, every text in `src/seller-ads-copy.js`, routes in `src/seller-ads-routes.js`,
  an EU VAT number read in the Commission's register by `src/eu-vat-register.js`, only for a country sold now and with
  `SELLER_AD_VAT_REGISTER=on`; `SELLER_ADS_USDC=on`
  offers USDC beside the card to US orders outside New York, `src/seller-ads-usdc.js`;
  `SELLER_ADS_FREE_WEEKS=on` takes the operator's invitation codes to a free week, at most 5 in all, with no payment and so no
  refund or sale, `src/seller-ad-free.js`; the audience figures sellers read, `src/ad-audience.js`;
  `.claude/rules/payments.md`).
- `src/link-identity.js` (Link agent identity as a perk, off unless `LINK_IDENTITY_PERK=on`: a verified
  Link agent attestation token in `Authorization: PrivateToken` claims the first-call allowance under its
  own per-address count, `LINK_IDENTITY_IP_PER_DAY` (default 10); taken off the request before any payment gate, used
  once by its SHA-256 digest; a caller without one is served as before).
- `src/upstream-key.js` (bring your own key, off unless `UPSTREAM_KEY=on`: a listed tool takes the
  buyer's own provider key in `X-Agent402-Upstream-Key` and is priced at the own-key price, decided per
  request and again at settlement, x402 only; the header is stripped at intake in either state and
  never stored; `.claude/rules/payments.md`).
- `src/sponsored-listing.js` (sponsored listings, off unless `SPONSORED_LISTINGS=on`: one labeled ad row beside the
  organic results of a tool search, and a sponsored first call the advertiser funds; campaigns in a state document
  (`SPONSORED_LISTINGS_FILE` without a state database), each (tool, wallet) redemption record kept 13 months; the
  copy and switch in `src/sponsored-listing-copy.js` and `src/sponsored-switch.js`), `src/charge-waiver.js` (the one
  rule a sponsored first call's waiving rails, credits and a Tempo pull, read before they take a charge;
  `.claude/rules/payments.md`).
- `src/newsletter.js` (the newsletter, off unless `NEWSLETTER=on` and its sender, provider, postal address and own
  secret are set: double opt-in, a buyer is never added, confirm emails are capped for everyone together
  (a signup past the cap waits in line), an issue is sent only on the code of its exact text and once
  per reader across restarts; routes in `src/newsletter-routes.js`, the form in `src/newsletter-form.js`, the weekly
  steps in `docs/runbook.md`). Switched off, /privacy describes the list until it is deleted, within 30 days. An issue
  never repeats a demand board request (`src/newsletter-requests.js` stops a copy). No receipt or other bought-item email carries a line about the newsletter.
- `src/seller-weekly-note.js` (the weekly seller note, off unless `SELLER_WEEKLY_NOTE=on` and the newsletter's mail
  settings are set: a listed seller that passed its owner proof asks on its status page, by a signed short-lived form,
  for a free weekly email about its own listing; double opt-in, one address a listing, one note a week, unsubscribe
  deletes at once, mail counted against the newsletter's caps (`sharedCaps`), stopped while the listing or the proof is
  gone. A note holds the listing's own shown, opened and bought counts and, for at most three topics its listing sits
  in, how many searches none of our own tools matched, as a range ("fewer than 10", "10 to 24"), never a number; never a search's words, a caller or another
  topic. Display only. Words in `src/seller-weekly-note-copy.js`, routes in `src/seller-weekly-note-routes.js`,
  `scripts/test-seller-weekly-note.js`). `src/seller-first-sale.js` (off unless `SELLER_FIRST_SALE_MAIL=on` and the note is on): one
  email, once, at the router's first purchase from the listing for an outside buyer, asked for by its own unticked box on
  that form, counted from the day the address is confirmed; it reads a time only (`firstBought`, the rule behind "Bought through us"), names no buyer, tool or amount,
  and the note's unsubscribe ends both. Words in `src/seller-first-sale-copy.js`.
- `src/form-inbox.js` (hosted form inboxes: `form-inbox`, credits only, behind `FORM_INBOX`; credential-shaped
  fields refused and never stored, the bot-check secret sealed, a takedown and a records hold, retention enforced by
  a leased sweep; routes in `src/form-inbox-routes.js`, legal text in `src/form-inbox-copy.js`).
- `src/onramp-session.js` (`POST /api/onramp-session`, off unless `CDP_ONRAMP_PROJECT_ID`, `CDP_ONRAMP_API_KEY_ID`
  and `CDP_ONRAMP_API_KEY_SECRET` are all set: a one-time buy link for a wallet short of funds, minted only for a
  wallet that signs the route's stateless challenge (wallet sign-in layout, HMAC nonce bound to the address, 5 minutes,
  single use by nonce digest in the shared counter store); the address is never kept, and no page names the route
  while it is off).
- `src/ownership-proofs.js` (`X402_OWNERSHIP_PROOFS`, unset = none: operator-made signatures of this origin by a
  receiving address, checked at boot and served on `/.well-known/x402` and `/openapi.json`).
- `src/payment-refusals.js` + `src/refusal-mark.js` (the payment refusal record: one row per refused
  paid attempt, kept 90 days, read on `/__operator/refusals.json`; `.claude/rules/ops.md`).
- `src/operator-access-record.js` (operator sign-ins, live sessions' sign-outs, wrong credentials and writes, by a
  keyed client digest, kept 90 days, read on `/__operator/access-record.json`; `.claude/rules/ops.md`),
  `src/operator-sign-in-watch.js` (the page on an operator credential used from somewhere new; `.claude/rules/ops.md`),
  `src/operator-attempt-limits.js` (the wrong-credential budgets per address, tighter while guessing is elevated),
  `src/egress-refusal-log.js` (a refused outbound destination logged by class and path only, never the URL),
  `src/url-input-cap.js` (a URL past 8,192 characters in a URL-named field is the caller's 400, field named,
  before any work, read by `src/input-aliases.js` shapeRefusal; each URL of a plural field's list string is held
  to it alone; a data: URL is left to the tool's own size rule).
- `src/well-known-search.js` + `src/well-known-search-path.js` (GET and QUERY on
  `/.well-known/search`, answered by the `/api/find` serving path; `.claude/rules/mcp.md`),
  `src/well-known-indexes.js` (`/.well-known/api-catalog`, RFC 9727, and `/.well-known/agent-skills/index.json`, the served
  `/SKILL.md` with its digest; `scripts/test-well-known-indexes.js`),
  `src/home-markdown.js` (the homepage as markdown by Accept, `HOME_MARKDOWN`, off by default; `.claude/rules/cdn.md`),
  `src/router-listed-only.js` (hashed sellers the router lists and never buys from, plus
  `ROUTER_EXCLUDED_SELLER_HASHES`; `.claude/rules/index-router.md`).
- `src/research-retrieval.js` (the research reports' retrieval steps: canonical URLs, a per-site cap, passages
  of a long page scored against the sub-question, the recency window; pure code, measured offline by
  `scripts/eval-research-retrieval.mjs` from its recorded fixture; `scripts/test-research-retrieval.js`).
- `src/tools/summarize-kit.js` (`summarize`: a page or a text, model-backed, through the chat tier's
  handler in process); the `receipt-verify` tool (`src/tools/kit2.js`) and
  `POST /api/receipts/verify` share one check, `checkReceiptSubmission` (`src/receipt-signing.js`).
- `src/sale-repeats.js` (one sale per Solana settlement signature: the rule the ledger's writer
  and readers share), `src/sale-source.js` (the listed `utm_source` a card sale keeps; no public
  reader selects it).
- `src/caller-turns.js` (fair turns across callers on serial engines, the OCR engines),
  `src/caller-places.js` (a full queue's two bounds, shared with the audio decode pool: at the
  first a caller that already holds a place is the one answered busy and a caller holding nothing
  is queued over it; only at the hard bound, sized by memory, does a place change hands;
  `.claude/rules/media.md`), `src/board-refresh-slots.js` (the seller boards rebuild at fixed UTC
  slots, each waiting while another runs; a rebuild held back by the heap retries hourly, and
  `boardRefresh` on `/api/gateway-status` reads ok, held or stalled; `.claude/rules/ops.md`),
  `src/judge-timing.js` (per-backend and per-walk judgment times on
  `/__operator/judge-timing.json`; `.claude/rules/gateway.md`).
- `src/brand-mark.js` (the vector brand mark: `/logo.svg`, the favicons, the nav mark, the social
  cards' tile), `src/ask402-links.js` (the guide site's addresses, so a page never types one),
  `src/platform-integrations.js` + `src/agentcore-page.js` + `src/managed-agents-page.js` (platform
  pages under `/integrations/<slug>`: one list feeds the integrations index, the sitemap and `/llms.txt`;
  an entry with `listedWith` is served noindex and linked from none until its switch reads `on`:
  `MANAGED_AGENTS_PAGE` for the Claude Managed Agents page).
- `src/catalog-changes.js` (`/api/catalog-changes`: tools and packs added, retired and repriced, dated from
  `src/generated/catalog-added.json` (regenerated by `node scripts/published-slugs.js --write`, or
  `node scripts/gen-catalog-added.js --write`), the retirement registry and the changelog's Pricing items;
  `scripts/test-catalog-changes.js`), skill pack fixtures (`/skills/<pack>/fixture` and
  `/api/skill-packs/<pack>/fixture`: published example input and answer shape, `scripts/test-skill-fixtures.js`).
- `src/provider-regions.js` (OpenAI and Anthropic models are not served to a buyer where the company does
  not serve: another company's model answers, else the call is refused before payment),
  `src/provider-region-lists.js` (each company's own list, its page and the day it was read),
  `src/provider-region-tools.js` (`modelsFor`: the tools only such a model can answer; `.claude/rules/gateway.md`).
- `src/tools/dns-name-filter.js` (`canonicalDnsName`, `assertQueryableName`: a caller-chosen name
  is judged and queried in one canonical form), `src/tools/mailbox-provider.js` (email-validate's
  `mailboxProvider`, from the MX hosts already read), `src/tools/price-webhook-kit.js` (the
  `price-webhook` catalog entry).
- `src/listed-badges.js` (the badges on /listed, `src/listed-places.json`: read by this server about once a day through the
  guarded fetch, addresses from that file only, served unchanged at `/listed/badge/<id>.svg` under a policy that runs
  nothing; a badge with no good copy leaves its row the plain name link; `scripts/test-listed-page.js`).
- `src/official-surfaces.js` (the official packages and endpoints: /company, `official` in
  `/.well-known/x402` and the README section, from `src/generated/official-packages.json`; after
  adding, renaming or removing a published package run `node scripts/gen-official-surfaces.js --write`),
  `src/mcp-registry-auth.js` (`/.well-known/mcp-registry-auth`, on while `MCP_REGISTRY_AUTH_PROOF` holds
  a proof record; `scripts/test-official-surfaces.js`).
- `src/legal-summary.js` (the summary box and jump list that open /privacy and /terms; each page
  writes its own sentences), `src/skill-page-copy.js` (a skill pack page's short lead, when-to-use
  line and steps; the pack's full text stays the agent's copy), `src/tools/content-filter.js`
  (whether a provider's error is a content-filter verdict: the 422 `content_filtered` rule the video
  and image routes share), `src/funding-runway.js` (an early `low-soon` word for the spending and
  fee wallets, from the readings the low-water alarms take; `src/funding-notice.js` mails it to the
  operator once a wallet; `.claude/rules/ops.md`), `src/unread-reversal-notice.js` (one mail to the operator
  for refund and dispute events kept over a day; `.claude/rules/payments.md`).
- `src/capability-gaps.js` (tasks the catalog does not do: one named list that `/api/find`,
  `/api/route` and route-and-execute read, so a query in a family is a miss unless a row is named
  for it; `.claude/rules/index-router.md`), `src/find-scope.js` (`/api/find`'s scope lists: a part of
  a task not offered yet, set aside beside another check and named in `notOffered`, alone the
  `accessibility` capability gap; real words the typo fixer leaves alone;
  chain and API-spec tools ranked last on a website query; `scripts/test-find-scope.js`),
  `src/search-summary.js` (catalog.search row text on whole sentences, and `covers`), `src/tools/sec-rate.js` (one pace for every request
  this process starts to the SEC's hosts), `src/tools/lookback-stats.js` (the statistics the
  price-history tools answer in place of a source's series).
- `src/paid-answer-contract.js` (a named list of tools whose answer fields are stated in the 402 and the
  connector and checked on a route call: one that misses them answers 502 before settlement (503 with
  `originalStatus` through the CDN, `src/cdn-status-remap.js`); off unless
  `PAID_ANSWER_CONTRACT=on`), `src/spend-statement.js` (`/api/spend-statement`: a buyer's own paid calls,
  signed with the receipt key, for a credits key, a wallet session or a one-time EVM wallet signature; reads only),
  and catalog fingerprints in `src/mcp-fingerprints.js` (`/api/tool-fingerprints`, beside the connector's).
- `src/unpaid-input-check.js` (an unpaid request whose input the handler can only refuse reads its 400 before
  any 402: the request-shape refusals, the tool's own `validateInput`, else a required field absent beside declared
  names only; an empty request still reads the 402 and a request presenting any payment is left to its gate;
  `UNPAID_INPUT_CHECK=off`; `scripts/test-unpaid-input-check.js` reads every route),
  `src/wrong-method.js` (a registered machine route asked with another method answers 405 with Allow),
  `src/stable-error-code.js` `ERROR_ANSWER_SHAPE` (one shape for an error answer: `error`, `errorCode`, `hint`,
  `charged`; fields are added to an answer, never renamed), `src/tools/listed-option.js` (an option with a listed
  set of values refuses an unknown value with 400, never a silent default).
- `src/rails.js` chain copy is derived from the live offer (`liveRails()`: `RAILS` plus each gated rail the 402
  offers): the `RAILS_*` strings are live bindings, copy built at import writes a token
  (`resolveRailCountTokens`), and no page counts `RAILS.length` (`scripts/test-rail-count-one-source.js`).
  Static text (README, wiki, docs, package READMEs) states `hostedRails()`: `RAILS` plus each gated rail marked
  `counted` (BNB Chain: 12 networks). Counted is not settled: a rail moves into `RAILS` only after a payment settles on it.
  `src/rate-limit.js` `FREE_TIER_LIMITS` is the one place a page or a 429 reads the free limit from.
- `src/default-payer.js` (what the site says about the stdio package's `pay.fetch`: it pays other x402 sellers from
  the user's own wallet under default caps, never on the hosted connector; held equal to the package's caps),
  `src/payee-screen.js` (`/api/payee-screen`: free OFAC SDN yes or no for one payee, nothing kept),
  `src/blocking-domains.js` (`/__operator/blocking-domains.json`, operator only and never published, off unless
  `BLOCKING_DOMAINS=on`: domains that blocked the page-reading tools for several separate callers, read from the
  final answer; domain, reason and dates only),
  `src/payer-checks.js` (a `purpose=pay` seller lookup counted with a one-way digest of the install id;
  `scripts/test-default-payer.js`).
- `src/cdn-status-remap.js` (mounted first): the CDN replaces an origin 502 or 504 with its own page, so on a
  request it carried (`req.viaCdn` or CF-Ray; never our own loopback replays) a 502 or 504 is sent as 503 with
  `originalStatus` in a JSON body and `X-Agent402-Original-Status`; only the head on the socket changes, and
  `res.statusCode` reads the handler's status again for every reader in the process (`CDN_STATUS_REMAP`
  `all` or `off`; `scripts/test-cdn-status-remap.js`).
- `src/status.js`, `src/status-store.js`: `/status`, measured from outside production.
- `src/solana-history-rpc.js` (Solana transaction reads: public lane first, keyed lane behind it),
  `src/solana-activity-store.js` (the activity scans' state across restarts),
  `src/upstream-call-days.js` (per-caller daily call counts); detail in `.claude/rules/ops.md`.
- `src/stats.js`, `src/sales-ledger.js`, `src/seo.js`, `src/pages.js`, `src/guides.js`,
  `src/privacy.js`, `src/terms.js`, `src/security-page.js`, `src/company.js`.
- `services/lightning-wallet/`: the Lightning wallet service (the seed and wallet SDK live only there;
  the main server signs requests to it over private networking; `.claude/rules/payments.md`).
- `facilitator/`: self-hosted Stellar facilitator (own lockfile; redeploys only on
  `facilitator/**` changes).
- `scripts/`: tests and ops (canaries, sweeps, corpus, refunds, backups).
- `mcp/` (`agent402-mcp`), `tollbooth/`, `client/`, `adapters/`, `openclaw/` (`agent402-model-provider`):
  published packages. A package name starts with `agent402-` and carries no other party's mark; a
  framework is named only in a description or README, as what the package works with. `renamed/`
  holds each earlier name's last release, which forwards to its new name; the map is
  `scripts/lib/package-renames.js` (`scripts/test-package-renames.js`).
- `workers/`: Cloudflare workers (status probe, relays). `wiki/`: GitHub wiki source (CI-synced).
  `docs/`: ecosystem-listing copy.

## Conventions
- **Every change raises user, developer and agent experience together** (UX, DX, AX) and
  breaks none of them: a page, an API answer and an agent-facing surface (MCP, llms.txt,
  openapi, 402 bodies) are judged as one product.
- **UI work reads `DESIGN.md` first** (tokens, type scale, components, voice); page modules use
  its `var(--token)` and `var(--fs-*)` values, never raw hex or literal sizes
  (`scripts/test-design-tokens.js`).
- A tool whose EVERY upstream wait ends at a run's ceiling declares `endsAtCeiling`
  (`markEndsAtCeiling`, `src/run-ceiling.js`), set beside the handler, slug by slug; the mark is what
  lets `/ref` serve it, so a handler that gains a wait the ceiling cannot end loses the mark in the
  same change (`scripts/test-run-ceiling.js`).
- A sale on `/ref` is booked once on the private rail `referral` (`src/paid-rails.js`): every public
  sales figure (`/api/sales`, rankings, the scorecard) counts it at the buyer's price and names the rail
  `marketplace`, `/api/stats` counts it as a paid call, only the operator's margin view reads its net,
  and the direct routes' settle breaker, status words, tool-call log and failure monitor do not count it.
- Nothing a `/ref` route answers points a buyer at this server's own surfaces (catalog, prices, docs,
  a direct route), and a `/ref` copy is sold at the price listed for the same call on the public
  route: a slug whose published example names this host, or that the public route gives for less
  (proof of work, the trial parameter, the first-call allowance), is refused at boot with the
  reason, and a listed slug that is not served reads attention on the status word.
- A module that acts on a response's end registers with `responseOn`, `responseOnce` and `responseOff`
  (`src/response-events.js`), never `res.on("finish")` or `res.on("close")`: the response carries one
  shared listener per event, so a paid call stays under Node's listener bound, which is never raised
  (`scripts/test-response-listeners.js` scans src/ and counts a paid call's listeners).
- A repeat-use tool (`src/repeat-use-tools.js`: the perp, onchain SQL, price and chat routes buyers poll)
  never changes its answer shape in place: its example's fields are pinned in `scripts/repeat-use-shapes.json`
  (`scripts/test-repeat-use-shapes.js`) and a change ships as a new versioned route; its 402 lists Base then
  Solana first; `repeat-use-check.yml` buys each once a day and pages on a degraded answer.
- A protected tool is not changed in place: price up, a field, input or route gone or retyped, or payment moved before
  the work ships as a new version beside the old route. The list is private (`PROTECTED_TOOLS_FILE` or
  `PROTECTED_TOOLS_JSON`), never committed, and no public text or CI log names a tool on it;
  `scripts/test-protected-tools.js` compares with main and prints a count in CI, the names only when run locally.
- A tool is `{ route, name, slug, category, price, description, tags, discovery:{inputSchema,
  input/example}, handler }`. `handler(input)` returns JSON or throws an `Error` with
  `.statusCode`.
- A tool with a long description may set `pageSummary` (optional): a shorter text that only its `/tools/<slug>` page shows, with every
  credit, disclaimer and model-backed marking of the description; every listing keeps `description` (`scripts/test-description-length.js`).
- A tool whose answer is bytes (the `{ __binary, contentType }` sentinel) declares `mimeType`, the type its published example
  returns; listings, `/openapi.json` and `/api/pricing` read it (`src/tool-media-type.js`, `scripts/test-bazaar-contracts.js`).
- A tool that reaches the network on its own example is in `WALLET_ONLY_SLUGS` (`src/pow.js`), the
  egress set the strict example sweep grades by (`scripts/test-free-tier-egress.js` drives every tool on
  neither list and fails one that egresses). A tool that reads its upstream through another module (a
  shared read helper, or other tools' handlers as a bundle product does) writes the hosts in its own
  definition as a literal `upstreamHosts: [...]`; a sweep excuses its upstream's refusal only against
  the runner's direct read of a declared host (`scripts/lib/upstream-outage.js`). A keyed lane (the
  keyed provider's RPC lanes, CoinGecko's keyed host) is read only with the runner's OWN key,
  `OUTAGE_READ_ALCHEMY_API_KEY` and `OUTAGE_READ_COINGECKO_API_KEY` (unset = no keyed read; CI hands
  the strict sweep's runner the CI CoinGecko key under the second name), never a server's. A tool whose data is a
  DNS zone it queries declares it as `upstreamDns: [...]`; a resolver failure is excused only when the
  runner's own read of the same name fails too.
- A skill pack (`src/tools/skill-runner.js`) declares, as a literal `upstreamHosts` beside its mode, the hosts
  its steps' tools declare (`scripts/test-skill-pack-steps.js` holds the two equal). Its all-steps-failed
  answer carries `pack` and `failedSteps` in fields (`src/tool-error-fields.js`), and a sweep excuses it only
  when every step judged on its own answer is excused against a host the pack declares (`packOutageVerdict`).
- A bundle product (`src/tools/bundle-kit.js`) holds one read per upstream host per unit at a time,
  runs a leg the source rate-limited (its 429) once, and starts no further unit after it; a leg
  helper that answers the source's 429 in its own words marks the error `throttled`. Its published
  example stays inside what the keyless host allows, and the multi-unit path is covered offline
  through the real legs (`scripts/test-bundle-products.js`). `NON_METERED_ONLY=<slug,...>` narrows a
  local strict sweep to named tools and prints each one's attempts (refused under CI).
- **Honest claims.** Most tools are deterministic code; model-backed ones (the `/v1` LLM tiers,
  report products, media/embedding/answer tools) are marked `modelBacked` and public copy must
  say so. Never write an unscoped "no model in the serving path" or "every tool is
  deterministic"; `scripts/test-copy-absolutes.js` enforces this.
- Every tool must answer its own published example (`scripts/test-all.js`), and an example that
  returns empty arrays where the docs show data is a failure.
- The free (PoW) tier is an allowlist: a tool is PoW-eligible only when `src/free-tier.js` lists
  it and `WALLET_ONLY_SLUGS` (`src/pow.js`) does not override it, so a new tool is wallet-only by
  default. Add a slug there only for pure-CPU tools (no egress, key or model). Free-tier egress is
  a tested invariant (`scripts/test-free-tier-egress.js`), and so is a bounded run on long
  adversarial strings: `scripts/test-redos-free-tier.js` sends every free tool's and skill's
  string fields a hostile corpus while it times the event loop.
- The same guard sends every field of every free tool a structured corpus (rows that share no
  key, a spec whose schemas each reference the next twice, dates at the ends of the range, an
  object whose `toString` is not a function), bounds the size of each answer, and fails when a
  proof-of-work tool answers 500 or 502 to any of it.
- Request headers get the same corpus: `scripts/test-redos-request-headers.js` fills each header
  to the server's limit on every unpaid surface class and reads the longest event-loop turn from
  inside the server (`scripts/lib/loop-gap-preload.js`); a header reader it does not reach is
  timed there directly, so a new one is added to that list.
- A proof-of-work tool whose input holds a value that cannot be coerced (an object whose own
  `toString` or `valueOf` is not a function) answers 400 with the field named: the catalog wraps
  those handlers once (`src/caller-input-errors.js`). Every other bare TypeError or RangeError
  stays a 500 and is counted as a tool failure; a tool checks its own inputs for everything else.
- **Identity-bound routes** (memory, my-usage, attest, feedback) are keyed on the signed
  EIP-3009 `authorization.from` (`src/payer.js` `identityPayerOf`: null in FREE_MODE, where no
  header is verified); they are EVM-exact only and refused on Tempo/credits gates. A wallet session (`src/wallet-sign-in.js`, off by default) names the wallet only where no signed payer does, and never for attribution. Never weaken payer attribution. Never case-fold base58/Stellar addresses.
- Catalog floor: 400 entries, CI-checked by `node scripts/sync-count.js --check`. The home page,
  /start, /pricing, the tool pages and the agent front door (`src/front-door-copy.js`: /llms.txt,
  /openapi.json, the connector's server.describe and payment.info) lead with the owner-approved lead
  in `src/positioning.js` (`LEAD_*`, `LEAD_SENTENCES`, word for word; never reworded in a brief); the
  payment-and-trust sentence stays as `leadSentence()` for the surfaces that use it (the MCP
  instructions, page descriptions, /press, the README and the packages; its signed-receipt clause
  reads `receiptsServed()`).
  Catalog size appears only as a supporting line, as "500+ tools", never an exact number; runtime
  surfaces derive exact counts.
- Retired routes answer 410 with a replacement: add every retirement to `src/retired-tools.js`.
  `scripts/published-slugs.json` records every route ever published; after adding a tool or
  pack run `node scripts/published-slugs.js --write` (`test-retired-routes.js` fails otherwise,
  and fails when a published route is neither live, key-gated nor retired).
- **Upstream costs are private.** Model, speech, embedding, media and STT rates, the vendor
  card (X) and fixed fees (among them the per-use fee of the web search that report products and
  `/v1` web searches make through the model aggregator) live in `src/upstream-costs.js`'s table, loaded
  from `UPSTREAM_COSTS_JSON` (Railway; Actions secret) or `UPSTREAM_COSTS_FILE`, as does the
  meter markup (a buyer can derive it from any metered 402, so it is not a secret; it is kept
  in the table and never printed). Never commit a
  rate, never print one in a CI log, never type one in a test (`scripts/test-upstream-costs.js`
  scans the shipped trees and scripts). Blank the secret in every step that installs packages
  (`scripts/test-ci-secretless-install.js`). A drifted rate is a table edit, not a code change.
  A new key a serving path or a margin test reads goes in `REQUIRED` there, so a table
  without it reads `partial` on `/api/gateway-status` and the heartbeat pages; add it to
  `docs/example-upstream-costs.json` (placeholder numbers only) in the same change.
- Sitemap `lastmod` is per URL from `src/page-dates.js` (module commit dates, kit dates for
  tools, the printed date for legal pages, a report's own date; otherwise omitted), read from
  the committed `src/generated/page-dates.json`: after editing a page module or a tool kit run
  `node scripts/gen-page-dates.js --write` (`scripts/test-page-dates.js` fails when it is stale).
- Prices quoted in prose are derived from the catalog, never typed
  (`scripts/test-price-prose.js`); the "most tools" per-call band is `TYPICAL_PRICE_RANGE`
  (`src/typical-price-range.js`), and a markdown surface that quotes it must match its `text`.
  Skill-pack prices are generated (`node scripts/pack-prices.js --write`).
- A list answer that is a page or a capped sample says so in fields (`src/partial-answer.js`),
  not only in a prose note.
- Before adding a data source, read its terms.
- A read of an SEC host goes through `src/tools/sec-rate.js` (`SEC_STARTS_PER_SECOND_TOTAL` starts in any
  rolling second, shared across replicas and, with the shared store, across a deploy's overlapping
  processes by presence, `createSecPresence`): it paces our outbound reads, with turns fair across callers
  (`src/caller-turns.js`), and refuses nobody for how many came before; a read that cannot get its turn
  inside its bounded wait answers 503 with Retry-After, at once when the pace cannot reach its place in
  that wait, and a read of a run already paid for (settle first) is never refused by it; a read of a run
  armed to settle that has not reached its settle point is held where it would be refused and judged
  again at its place (`scripts/test-sec-rate.js`, `scripts/test-ticker-pack-pace.js`).
- A new refusal or miss rule is a narrow named list with controls that prove every other request
  is answered exactly as before: a capability gap is a family in `CAPABILITY_GAPS` with an `asks`,
  a `covers` and a case with controls in `scripts/test-capability-gaps.js`.
- The scheduled crawl sends one seller route at most one unpaid price read per
  `ROUTE_PROBE_MIN_INTERVAL_DAYS` (default 7; `src/crawl-cadence.js`, printed on /crawler;
  `scripts/test-route-probe-interval.js`).
- Page-length budgets count words with one module, `scripts/lib/page-words.js` (its named modes
  are pinned by `scripts/test-page-words.js`); a budget test never carries a counter of its own.
- Tests use port 0 (or a port below 32768) and read the bound port back
  (`scripts/test-port-hygiene.js`).
- Public copy: first-party and affirmative, no competitor names, no em dashes, US spelling
  (`scripts/test-us-spelling.js` reads the markdown trees, the page modules and every tool
  description; a quoted token or an object key is a contract value and is not read).
- Copy that offers something reads the switch that sells it (`creditsSalesEnabled()`), and is
  guarded by test-static-pages, test-legal-dates, test-wire-count-copy, test-pack-copy-retired
  and copy-absolutes. No third-party seller or counterparty name in any tracked file
  (`scripts/test-no-third-party-names.js`, also run by `.githooks/pre-push`); the one exception
  is a bare badge line in README.md's "Independent records" section. No hidden
  character (TAG text, zero-width, bidi, variation-selector carrier, soft hyphen) in an
  instruction file: `scripts/test-hidden-chars.js` scans CLAUDE.md, `.claude/`, `wiki/`, `docs/`,
  the package READMEs, the adapter READMEs, the coding-agent plugins under `plugins/` and the
  plugin manifests, `src/mcp-http.js`, `src/mcp-flagship.js`, `src/server.js` and
  `mcp/index.js`; the same scan (`src/hidden-chars.js`) is a listing finding in the index's
  injection screen.

## Key machine-readable surfaces (free)
`/health`, `/api/pricing`, `/openapi.json` (short, under its byte limit, `src/openapi-compact.js`), `/openapi-full.json`, `/llms.txt`, `/.well-known/x402`,
`/api/reliability`, `/api/find?q=<task>`, `/.well-known/search`, `/api/route`, `/api/index`, `/api/reputation?seller=<host>`, `/api/payee-screen?address=<payTo>`, `/api/stats`,
`/api/tool-fingerprints`, `/api/spend-statement` (the caller's own account only),
`/api/status`, `/api/gateway-status` (bucketed status words only, never numbers; its `legend` is one
sentence per word from `src/gateway-status-legend.js`, a new field or word adds its line there), `/robots.txt`,
`/sitemap.xml`, `/.well-known/glama.json`, `/x402-test` (payment-refusal diagnostics).
Operator-only surfaces live under `/__operator/*` (token-authed); the operator view of a public
surface reads `X-Operator-Token` only, since `Authorization` there is a buyer's credential.
Such a route calls `operatorView(req, res)` (server.js): every answer varies on the header, and an
elevated one is `private, no-store`, so a shared cache never keeps it.
`/__operator/routes.json` lists every operator route from the router (`src/operator-routes.js`);
`scripts/test-operator-routes-refuse.js` calls each one without the token and expects 404, so an
operator route is registered on the app itself (a mounted router is not listed and fails it).
Every answer carries nosniff, a referrer policy and HSTS, a parser-refused request included
(`src/security-headers.js`; per surface class in `scripts/test-security-header-surfaces.js`).
A browser operator session ends after `OPERATOR_SESSION_IDLE_SECONDS` (default 1800) with no
request, inside its 8-hour lifetime; a write carrying the session cookie needs Sec-Fetch-Site
`same-origin` or an Origin equal to BASE_URL's (a header-token caller needs neither).
Each caller holds its own token (`src/operator-actors.js`, `OPERATOR_ACTOR_TOKENS`: actor ->
SHA-256 digest and rules `<METHODS> <path>`, exact or `/*` prefix, or the `settle-via`
capability); outside its rules a token is answered as no credential and counted as a wrong one
(`fail-scope`). One actor per workflow, reading `secrets.OPERATOR_TOKEN_<ACTOR>` before the shared
secret; the table is `docs/operator-actors.md` (held to the workflows and routes by
`scripts/test-operator-actors.js`): ad-refund-check POST seller-ads/refund-check and ad-refund-send POST
seller-ads/refund-send (both `seller-ad-refund.yml`, no shared fallback); brave-reconcile and charged-failure-alert GET /__operator/stats;
credits-winddown GET wind-down.json, POST wind-down/refunds; dataset-health GET dataset.json;
heartbeat POST /api/status/probe, GET /api/gateway-status, GET referral.json, serving-health.json,
mpp-reconcile.json; paid-canary POST /api/status/probe; ref-check GET referral-routes.json;
refund-backfill POST refunds/backfill; refund-monitor GET refunds.json; refund GET refunds.json,
POST refunds/update, sanctions-events, lightning/refund-send; solana-refund-send GET refunds.json,
POST refunds/update; spend settle-via, POST seller-verification; wish-issues and wish-reports GET
wishes.json (paths under /__operator unless shown). Five more actors are held by hand, not by a
workflow (buyer-acknowledge, operator-read, scoreboard, tweet-image, x402scan-seed), and
`scripts/operator-legacy-check.js` counts recorded uses of the shared token; both are in
`docs/operator-actors.md`. The shared token works until
`OPERATOR_LEGACY_TOKEN=off` (`operatorLegacyToken` on the operator view). The console signs in
with a passkey (`src/operator-passkeys.js`, `src/webauthn.js`, node:crypto only): once one is
registered no token opens a browser session (header automation unchanged); enrollment needs
`OPERATOR_PASSKEY_ENROLL=on` and a browser session, removal a passkey session
(`scripts/test-operator-passkeys.js`).

## Dev / CI / deploy workflow
- **Develop on branch `claude/sweet-brown-i99jl3`.** `main` is protected: PR required, never
  force-push `main`, never delete the dev branch. The dev branch is never force-pushed by hand;
  the one exception is `scripts/sync-dev-branch.sh` (run by `merge-on-green.sh` after every
  merge), which moves it to main's head only when no PR is open from it and merging it would
  change nothing on main.
- CI is `.github/workflows/deploy.yml`, triggered by pushes to the dev branch or `main`. Every
  dev push runs all test lanes. Jobs are gated by commit-message markers: `[test]` (tests),
  `[deploy]` (Railway), `[publish]` (npm + MCP Registry), plus `[probe]`, `[paytest]`,
  `[drain]`, `[purl]`. `[deploy]` and `[publish]` run only from `main` (environment branch policy).
- **Put the marker in a COMMIT SUBJECT on the branch, not the PR title.** The markers job
  parses subject lines only, and `merge-on-green.sh` merges with `--merge`, which puts the PR
  title in the merge commit's body.
- **A push to `main` tests and deploys unconditionally**; merging is shipping.
  A run on `main` is never canceled by a newer push (cancel-in-progress applies to the dev
  branch only): a second merge's run waits for the first, and every job has `timeout-minutes`
  (`scripts/test-ci-gating.js`).
- **Flow:** commit to the dev branch with `[test]` only (never `[deploy]` on dev), push, open a
  draft PR, let CI run, merge with `scripts/merge-on-green.sh <pr>` (push-event run, every
  required check green, pinned to the tested SHA, and a clean Snare counts block for that
  SHA posted as a PR comment by the owner, a member or a collaborator, never the findings; `--no-snare` overrides).
  It also needs the batch gate's other five reviews (Devil, money and security, copy rules, performance
  and operations, merge integrity) recorded for that SHA in one block, each SHIP with 0 to fix
  (`scripts/lib/required-reviews.js`); no flag skips them on its own: `--no-reviews`, the owner's override for a PR the
  batch gate does not cover, is refused unless `MERGE_NO_REVIEWS_PR` names that PR for the run, and never beside
  `--no-snare`; it sets aside only a PR with no reviews block, and one that is posted is read and refuses unless it
  passes for that SHA. It refuses on changes requested in any review of that SHA, by
  anyone (no flag skips it), and on an unknown flag. An outside review runs only on request:
  `--outside-review` waits up to `OUTSIDE_REVIEW_WAIT_SECONDS` (default 1800) for the outside
  reviewer's pinned summary of that SHA (its login and markers are `OUTSIDE_REVIEW_*` settings,
  never named in the repo) and refuses on a Critical or High finding, any item its summary lists
  under "To fix before merging" whatever its severity, a summary in neither known form
  (`scripts/lib/outside-review-summary.js`), or no current summary. It is asked for at most once for a
  release and is not one of the required reviews: the head that carries its fixes is re-checked by Snare
  and merged without the flag.
- A merge to `main` is not a package release: check `npm view <pkg> version` against the local
  `package.json`.
- `[publish]` runs npm (the `publish` job, before the deploy) and then the MCP Registry
  (`publish-registry`, after the deploy; nothing waits on it): the name `tools.agent402/agent402` is
  granted on the proof production serves (`MCP_REGISTRY_AUTH_PROOF` on Railway, read first by
  `scripts/registry-proof-check.js`) and the login reads the environment secret
  `MCP_REGISTRY_PRIVATE_KEY` (environment `agent402 / production`); the earlier name is marked
  moved there (`scripts/test-registry-name.js`, `scripts/test-ci-gating.js`).
- The deploy job's "Bazaar listing validation on the new build" step (after Verify, keys blanked)
  runs `scripts/bazaar-validate.js` against production up to three times a minute apart and
  grades the runs per route (`scripts/bazaar-gate.js`): a route valid on any run passes, a route
  read INVALID and valid on no run fails the job, a route no run could read warns
  (`scripts/test-deploy-release-order.js` pins the step; `scripts/test-bazaar-gate.js` runs it).
- `heartbeat.yml` probes prod on a schedule and opens issues for outages and low balances; a
  daily paid canary (`scripts/paid-canary.js`) buys across every rail. No open issues = healthy.
- An issue a scheduled check opens is public, so it carries fixed neutral text: the title
  `Scheduled check needs review: <check name>` and a body that links the run
  (`scripts/lib/monitor-issue-text.js`). Which reading, route, model or upstream it was stays in
  the run log, or the status Worker's own log. `scripts/test-monitor-issue-wording.js` holds every
  workflow and the Worker to it and lists the exceptions (a check whose issue body is its saved
  state, a buyer's own report), so a new check's issue uses the same text. A workflow files a
  check's issue only through `scripts/check-issue.js --title "$TITLE"`: it comments on the open
  one, reopens the one closed within seven days (`workers/status-probe/src/reopen-window.js`, the
  rule the Worker applies too), else files a new one. A check's earlier
  titles are in one list, `workers/status-probe/src/previous-issue-titles.js`: the Worker reads it,
  and every job that looks an issue up first runs `scripts/adopt-issue-titles.js`, which gives an
  open issue under an earlier title the current one (`scripts/test-issue-title-adoption.js`); a
  renamed check adds its old title there.
- Keep-alive knobs (repo variables): `BAZAAR_PRICE_CHANGE_MAX_USD` caps the deploy job's one buy
  of each route whose fixed price changed (default 5), and
  `BAZAAR_PRICE_CHANGE_MAX_ROUTES` its route count (default 100, sized to the step's time
  bound, so a repricing deploy buys its own changes and no hand pass is needed). `CANARY_BURNER_LOW_USD` (default 1) is now a floor: the heartbeat's burner low-water
  mark is one above-ceiling keep-alive pass plus the most one presence check may sign (its three
  buys at their caps, read from the same repo variables) plus one repeat-use check's run cap
  (`REPEAT_USE_CHECK_MAX_USD`) plus a margin, read from the live catalog
  (`scripts/keepalive-plan.js low-water`), never under it, and the variable alone when the
  catalog cannot be read.
- `bazaar-presence.yml` reads the CDP listing every four hours (`scripts/bazaar-presence.js`, two
  full passes at least; an hourly fallback cron checks only when no run has checked in 5 hours,
  `scripts/lib/presence-fallback.js`) and buys each route missing from every pass once per absence through
  `refresh-bazaar.js` MODE=missing with an explicit slug list (`REQUIRE_SLUGS=1`); exempt kinds
  are never bought there, except a lasting-effect route on `CLEANUP_BUYS` (`scripts/lib/keepalive-plan.js`:
  browser-session, whose example opens a session and closes it in the same paid call; the buy is
  refused unless its body closes, and fails unless the answer confirms it; decide-execute, whose
  fromInput is a plan sketch of our own pure-CPU tools: the buy is refused unless every step is on
  `DECIDE_EXECUTE_CLEANUP_SLUGS`, and fails unless the run is complete on those tools alone, with
  nothing paid to an outside seller; price-webhook, coin-alert and policy-alert, whose examples name a
  documentation host as the receiver: the buy is refused unless its `url` is one, and fails unless the
  answer says `registered: false` and `delivers: false`; testnet-fund, whose example funds this server's own
  receiving address on Base Sepolia: the buy is refused for any other address, network or token, and fails
  unless the answer says funded there; route-execute-plus, -mid, -max and -pro (every tier but the base one,
  which the paid canary buys), whose body names one of those pure-CPU tools by slug, run in process:
  refused with a task, include, target or maxUsd, and failed unless the receipt names the internal seller; the six memory writers and feedback, bought through a cleanup
  sequence (`CLEANUP_SEQUENCES`, `runCleanupSequence`), every step held to its rule before signing: memory
  writes a fixed key, text and throwaway grantee in the signed payer's own namespace and removes each in the
  same run, then fails unless the final reads find no keep-alive key, grant or document (a leftover of an
  earlier run is removed then); feedback rates a call of its own run, and no tally counts a verdict from
  one of our own wallets). MODE=slugs buys exactly an explicit list, refused whole on a slug with no
  cleanup rule. A sequence route is sized by its whole sequence under the presence caps. Any other lasting-effect
  route is logged as not buyable here and never pages. A route priced above the ceiling is a second buy in a process of its own,
  filled cheapest first (a route an earlier check left waiting goes first) while the buy stays within
  three routes and the repo variable `BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD` (unset: the default in
  `scripts/lib/keepalive-plan.js`, at least route-execute-pro's list price, so the dear tiers are
  bought there), which is also the most that process may sign; a route with no room beside the ones
  bought waits, missing, and a later check buys it, and one over the caps alone is refused and asked
  again on each check. A route the feed
  lacks that CDP's validator
  reports valid and indexed, with a crawl at most 6 hours before the check and the route first found
  absent at most 6 hours before it (`FEED_LAG_GRACE_MS`: the feed lags a fresh crawl), is not
  missing, bought or paged, and the log names it; an invalid route, an older or future crawl, a
  longer absence, or a failed or capped validator read leaves it missing. The repo variable
  `BAZAAR_PRESENCE_MAX_USD` caps one run's buy (default 2; more than 10 routes also refuses).
  One issue opens on a route missing two checks in a row and absent 24 hours, or three unreadable checks in a row;
  a buy step that fails is retried once on the next check that finds the route still missing.
  Each listed card is also read against /api/pricing (`scripts/lib/card-drift.js`): a card whose
  amount is no price, or that names a retired or unoffered network or asset, or a scheme the route
  no longer offers (an `upto` the row does not mark), is a stale card, bought once per episode
  in the room the missing routes leave under the same caps (amount class first, the rest queued
  for a later check); one issue under its own fixed title opens on an amount card still stale two
  checks after its buy.
- `bazaar-mcp-listings.yml` buys the hosted connector's MCP tool listings (the fixed-price
  flagship tools the catalog serves: pdf.markdown, macro.series, weather.current, browser.render,
  memory.read; `scripts/lib/mcp-listings.js`) through the connector's x402 transport, once each:
  `refresh-bazaar.js` MODE=mcp takes an explicit list (catalog slugs or dotted tool names) and
  refuses the run on any other entry. It signs only an offer that pays the address the server
  publishes at `/.well-known/x402`, holds exactly one plain exact USDC accept on Base at the list
  price and asks ten minutes of validity or less; each signature is held to its listing's price
  and the run to the listings' prices together. A dispatch buys its `slugs` input; the twice-daily
  run (the feed drops a listing's row 17 to 20 hours after its last purchase; at most
  `MCP_PASS_MAX_GAP_HOURS` apart, `scripts/test-mcp-listing-tools.js`) buys the plan's list only
  while the repo variable `BAZAAR_MCP_KEEPALIVE` is `on` (the burner low-water mark counts one
  day of passes, `MCP_PASSES_PER_DAY`, only then). The plan job holds no key and joins no
  concurrency group; only a run on main buys. One issue records the listings a pass did not buy
  and closes when a run buys them (`scripts/mcp-listings-issue.js`). The presence check reads the
  listings (`/mcp#<tool>`), names in its log each one that was listed and left, pages on one
  missing two checks in a row and absent 24 hours under its own issue (fixed text, never the route issue) whatever
  that switch says, and buys one that was listed and left once per absence through MODE=mcp with
  an explicit list, refused whole over the repo variable `BAZAAR_PRESENCE_MCP_MAX_USD` (unset: the
  live listings' list prices together). The three presence buys run in the one job that holds
  the keep-alive concurrency group, each only on main;
  `bazaar-validate.js --mcp` checks the offers. A listing retired by a deliberate flagship change
  (`RETIRED_MCP_LISTING_TOOLS`) is logged as expected while it stays in the feed and never counted.
- The heartbeat also pages (one issue) on a security advisory in triage longer than the repo
  variable `ADVISORY_TRIAGE_MAX_HOURS` (default 24), and on a read it cannot make
  (`scripts/advisory-triage-check.js`): it reads with the Actions secret `ADVISORY_READ_TOKEN`
  (fine-grained, this repo, Security advisories read and Dependabot alerts read); a GHSA id in
  the repo variable `ADVISORY_TRIAGE_ACK` (comma list) does not page. The issue is the fixed
  neutral text (no id, age or count), never commented on while open; ids and ages go to the job log.
  The same token pages (one issue, and one more on a read it cannot make) on an open Dependabot
  alert past its patch target (`scripts/dependabot-alert-check.js`): critical past the repo
  variable `DEPENDABOT_ALERT_MAX_HOURS` (default 48), high past `DEPENDABOT_HIGH_ALERT_MAX_HOURS`
  (default 168), counted from the alert's creation; a GHSA id or alert number in
  `DEPENDABOT_ALERT_ACK` (comma list) does not page; same fixed text, numbers and ids in the log.
- `model-drift.yml` runs the live-catalog guard (`scripts/test-gateway-model-ids.js`) every 6 hours,
  never on a push, and keeps one issue open while it fails (a cost row under its dearest live
  endpoint, or more than 15% above it for every servable model the row owns); a run whose only
  failure is stale-high waits for the next run and pages only when that one reads the same
  (`scripts/model-drift-page.js`; a missing or stale previous result pages); its output is
  redacted before the log and never reaches the issue (`scripts/test-model-drift-redaction.js`).
- `bazaar-rank.yml` checks twice a week that our own routes answer our main discovery queries
  (`scripts/bazaar-rank-monitor.js`) and keeps one issue open naming each query absent for 7 days; a query
  text in the repo variable `BAZAAR_RANK_ACK` (comma list, unset by default) does not page, and a
  week whose search cannot be read records "not measured" and never pages or closes the issue.
- `listing-rank-record.yml` records daily where our routes come back for twenty buyer queries (`scripts/bazaar-rank-record.js`), sealed under the Actions secret `BAZAAR_RANK_RECORD_KEY`
  (cache and 90-day artifact; `--read` opens it locally), never in a log, an issue or a file here. One issue opens
  while a query we stood in the top five for is absent two days running, another while a search is unread three days in
  a row; a failed read is never a drop. The second search is read only with its address in the Actions secret
  `RANK_SECOND_SEARCH_URL` (unset by default): set it only once that service's terms or written permission allow it.
- `outside-graders.yml` reads weekly what each outside grader in the Actions secret `OUTSIDE_GRADERS_JSON`
  (labels and addresses, never in a tracked file) says of our listing (`scripts/outside-graders.js`: two reads a host,
  twenty a run, no redirects) and pages one issue on a new warn or fail or a lower score against last week's
  cached items; unreadable three runs in a row pages; unset reads nothing and the run fails as "Not checked" (`scripts/test-outside-graders.js`).
- `protocol-drift.yml` reads daily the x402 specification folder, the MPP library's latest release and the npm
  latest of every pinned `@x402/*` package and `mppx` (`scripts/protocol-drift.js`), and pages one issue on a
  specification version above the one we state, a new extension or scheme name, or a pin of ours behind a release for
  7 days (`scripts/lib/lag-wait.js`; the run summary names it meanwhile); a published security advisory
  that names a pin pages the day it is read.
- `outside-listings.yml` reads, once a day, every outside copy of what we sell against live production
  (`scripts/outside-listings-check.js`: the AWS Marketplace listing's uploaded schema, the public
  explorers' and indexes' records for our host, the MCP Registry entry, npm versions, the pay skills
  listing's prices and networks, the plugin's ClawHub scan state and served version, and the MCP tool
  listings from the presence check's saved state), each surface under its own request budget. A finding
  is money (a price, network or scheme a buyer or spend policy reads differently), claim (a data source
  we no longer read named in a listing, `RETIRED_SOURCE_NAMES`), listing (a ClawHub scan of suspicious or
  malicious) or copy (logged only); one issue opens on a money, claim or listing finding read two runs in
  a row or a surface not measured three in a row,
  never on a skipped one; a price listed above ours waits 7 days first (`scripts/lib/lag-wait.js`). A key in the repo variable `OUTSIDE_LISTINGS_ACK` does not page. The AWS
  surface reads only with the Actions secrets `AWS_MARKETPLACE_READ_KEY_ID`/`_SECRET` (a DescribeEntity-only
  key, never the catalog write key) and the repo variable `AWS_MARKETPLACE_PRODUCT_ID`; unset, it is skipped.
- `ref-check.yml` reads the referral copies daily, unpaid, at most 80 reads (`scripts/ref-check.js`):
  each `/ref/<slug>` (from the operator-only `/__operator/referral-routes.json`, read with the Actions
  secret `AGENT402_OPERATOR_TOKEN` on that one read; which tools a marketplace sells is never public) answers one exact Base USDC accept to the split
  contract its setup document names (and the repo variable `REF_CHECK_PAY_TO`, when set), at the
  public route's price, with the attribution token echoed; the facilitator the offer names lists our
  kind and answers /health; `referralSettlement` reads ok. The network's hosts are read from the
  offer, never written down. Two failing runs in a row page (the previous result in the Actions cache;
  none readable pages); a changed token version is a logged finding. The run log and job summary are
  public, so they carry the result, failure classes and decision only, never a slug or a slug or read
  count (`--detail` prints those on a local run). Paid round trip: offline in `scripts/test-referral-gate.js`.
- `buyer-journey.yml` walks a first-time buyer's path weekly from public surfaces only (`scripts/buyer-journey.js`):
  pages in Chromium at 375 and 1440 px, the docs' snippets run as printed, the docs' example tool bought once
  with each stock client the docs name (installed fresh, secretless) with its receipt verified, and `/api/find` on
  the docs' tasks. Each buy is signed at list price and a run is refused whole over the repo variable
  `BUYER_JOURNEY_MAX_USD` (counted in the burner low-water mark); the buying job joins the keep-alive group only
  while no keep-alive pass or presence check holds the burner. A failed payment pages at once, another step on two
  runs in a row (`scripts/lib/buyer-journey-result.js`; `scripts/test-buyer-journey.js`).
- `index402-sync.yml` reprices our 402 Index listings daily (`scripts/index402-sync.js`); its removals are a
  plan unless the repo variable `INDEX402_REMOVE` is `1` or the dispatch's `remove` input is set, at most
  `INDEX402_REMOVE_MAX` (default 100) a run (`.claude/rules/ops.md`).
- `scan-listings-refresh.yml` asks x402scan and MPPScan, after each deploy of main, to read our `/openapi.json`
  again (`scripts/scan-listings-refresh.js`): one free write per site per run at most, only when the catalog changed
  or the copy shows a new difference, never a first registration. It signs a sign-in message with a wallet made for
  the run and refuses a 402 that asks for a payment. One issue opens only when a refresh loses listings
  (`scripts/test-scan-listings-refresh.js`).
- `disk-snapshots.yml` reads daily, with reads only, the hosting provider's disk snapshot settings against what
  /privacy says of them (`scripts/disk-snapshots-check.js`): the database disk carries the daily schedule alone and
  every snapshot on it is a daily one that expires within 7 days of when it was made, the shared store's disk and any
  other disk carry no schedule, and no snapshot outlives `backupKeepDays()` or lacks an expiry. It fails closed: an
  unset repo variable (`RAILWAY_PROJECT_ID`, `SNAPSHOT_DATABASE_VOLUME`, `SNAPSHOT_STORE_VOLUME`), a refused token or a
  disk it cannot read is a finding, and one issue opens on any finding (`scripts/test-disk-snapshots-check.js`).
- Other workflows gate on their own `.github/trigger-*` path filters, independent of deploy.yml.

## Splitting work across agents
- Fan out only where steps are independent: a step that does not read another step's output
  runs beside it. Two steps that write the same file, store or wallet are not independent.
- Give each parallel agent its own worktree and branch, and merge the branches into the batch
  in one place; never let two agents edit one checkout.
- Reduce in code where possible (counts, diffs, exit codes) and keep what returns to the
  parent short, so the merge step never has to hold every agent's full output.
- Verify with fresh context: before a batch PR, a reviewer that did not write the change reads
  the full diff against `main` and runs the suites the change touches. The author's own
  passing run is not that review.
- Anchor every claim of done on something outside the agent: a test exit code, a CI run, a
  live read of production.

## Testing (run locally)
- Free-mode boot: `FREE_MODE=true PORT=3000 node src/server.js`, then
  `TARGET_URL=http://localhost:3000 node scripts/test-all.js` and `scripts/test-mcp-all.js`.
  If another app holds :3000, boot on a free port and export `TARGET_URL`. A hand-booted server keeps
  its file stores in `data/` inside its own checkout (`src/data-root.js`; the first boot line names
  the directory), never the shared temp directory, so two worktrees never open one SQLite file;
  `AGENT402_DATA_DIR` moves it. `node scripts/self-host-quickstart.js` runs the wiki's quick start.
- CI runs parallel lanes; `scripts/test-ci-gating.js` derives them and requires each to gate
  deploy/publish. Browser page checks and both catalog sweeps live in the sweeps lane.
  A lane's script list lives in `scripts/ci/lanes/<lane>.sh` under the `# @step N` its
  deploy.yml step runs (`bash scripts/ci/run-step.sh <lane> N`); add a test line there, and
  guards read deploy.yml through `scripts/lib/ci-workflow.js`.
- Paid-mode tests boot their own server: `scripts/test-idempotency.js`, `client/test.js`,
  `scripts/test-mpp-shim.js` (run MPP paid-path suites alone; they share a local stats DB).
- Metered slugs (LLM tiers, search, report products) are excluded from the catalog sweeps
  (`METERED_SLUGS` in `scripts/test-non-metered-examples.js`) because CI holds no third-party
  keys and must never spend upstream. Their inputs are covered by `scripts/test-report-probes.js`;
  the synthesis half is driven by hand with `scripts/audit-metered.mjs` (not in CI).
  `scripts/known-answer-run.mjs` checks model-backed answers against answers fixed in advance on a local
  FREE_MODE boot under a spend cap (`KNOWN_ANSWER_MAX_USD`, default 3), never in CI; offline test `scripts/test-known-answer-run.js`.
- Correctness corpus: `scripts/test-corpus.js` (second inputs per tool, asserting values).
- Unit/offline: `scripts/test-memory.js`, `test-find.js`, `test-discovery.js`,
  `tollbooth/test.js` + `edge.test.js` + `features.test.js`, and the many `scripts/test-*.js`.
- Raise the MCP free-tier limit for sweeps:
  `AGENT402_MCP_MAX_PER_MIN=999999 AGENT402_MCP_MAX_PER_HOUR=9999999`.
- Independent MCP client: `scripts/mcp-client-check.js` reads `/mcp` with the reference SDK
  client (a handful of free calls, no wallet); `scripts/test-mcp-client-check.js` runs it against
  a port-0 boot and a drifted stub, and `mcp-clients.yml` runs it against production every 6
  hours (`MCP_CHECK_TARGET=prod`), paging one issue.
- A skipped integration test is not coverage: under `CI`, a missing dependency must fail.
  `scripts/test-no-silent-skips.js` scans every suite for a whole-suite skip with no CI check
  beside it; its exception list may only shrink.
- An offline suite imports `scripts/lib/offline-stores.js` FIRST (before any `src/` module): it
  clears `REDIS_URL`, `STATE_DATABASE_URL` and the journal switch, which modules read once at
  import, so a developer's shell never puts the suite on a shared backend. A suite that boots a
  server spreads `ownStoreEnv(label)` (`scripts/lib/own-stores.js`) after `process.env`, so every
  file store lands in its own temp directory and two servers never share a SQLite file. Every
  suite that reaches `src/` gets a stats store of its own from its first import (the offline pin,
  or `scripts/lib/own-stats.js` in a suite that runs on a real store); `scripts/test-stats-store-hygiene.js`
  fails a suite without one.
- A suite that edits a module in a copy of the tree makes the copy with `copyModuleTree`
  (`scripts/lib/tree-copy.js`): its `MODULE_TREE` lists every top-level path a `src/` module reads
  by a relative URL. `scripts/test-module-tree-copy.js` fails a path read from `src/` that is not
  on the list and a suite that copies `src/` on its own.

## x402 settlement ordering (CRITICAL)
The installed `@x402/express` **runs the handler FIRST, then settles**, and only settles a
`<400` response. For any handler `statusCode >= 400` it cancels settlement, so the buyer is
**not charged**; if settlement of a `<400` response fails, it discards the buffered body and
returns a 402. So a 4xx/5xx is never charged (one exception below), and a 200 is charged only
if settlement then succeeds. We never declare the opt-in upfront payment flow: no 402 names a
payment flow. Anything that caches, credits or bills on handler status before settlement is
unsafe: key it off the FINAL response (`res.on("finish")` with `res.statusCode === 200`). The
idempotency cache, credits debit and refund ledger all follow this rule.
Through the CDN a 502 or 504 leaves as 503 with `originalStatus` (`src/cdn-status-remap.js`); every
in-process reader, these included, still reads the handler's 502 or 504 from `res.statusCode`.
(`node_modules/@x402/express/dist/esm/index.mjs`.)
**One exception, settle first** (`src/settle-first.js`; `GATEWAY_SETTLE_FIRST=off` removes it).
Normal operation is unchanged: every buyer is served first and charged only on success. On the
routes in `SETTLE_FIRST_SLUGS` (server.js: the `/v1` model and image routes, dub, web search and
answer, image generation, speech, transcription and judgment, the report products, and the batch tool), an x402 `exact` payment is settled
BEFORE the handler's upstream work when `gatewaySettleFirstPlan` names its buyer: per wallet,
always, a wallet (per network) or one authorization holding `GATEWAY_SETTLE_FIRST_UNSETTLED_MAX`
(2) /v1 runs that did not settle, with no settled call since, caused by the buyer (insufficient funds,
an expired or invalid authorization, a hang-up without a ticket), or a settle that ended without showing
whether the transfer was sent (`settlement_unconfirmed`, the one named exception in `src/settle-fault.js`);
other facilitator, network or server failures no longer count (nor does an unknown cause); and, only while
the BUDGET MODE is on (`src/settle-first-meter.js`), a wallet with no settled call in the window
and no paid sale on the books. The budget mode is on while the rolling 24-hour upstream cost of /v1
runs that ended unsettled, whatever the cause (the upstream's own figure or the cost table's rate for the run, else its
quote), plus the price at risk of never-settled wallets' runs served first and still in flight, is
at or over `GATEWAY_SETTLE_FIRST_BUDGET_USD` (5), or the meter cannot be read, or
`GATEWAY_SETTLE_FIRST=always`; the batch tool has a figure of its own against the same amount (`BATCH_LANE`: an unpaid batch adds the tool's price for each input its source did not fail; and a batch settles once its first inputs have answered (at least one for a short batch, three for a long one) and the rest clearly fits in its time or just before the payment expires, so those inputs run ahead of the settlement, and a later input's failure follows it; a buyer whose unpaid batch a limit of ours cut short has its next ones charged so for 30 minutes instead of counted by the per-buyer guard, where its payment can be charged first (exact, a Tempo pull); any other payment is counted, `src/batch-charge-first.js`); each is one figure across replicas and restarts (Redis tally
`sfm-cost`, window `sfm-risk`), and no figure is ever public. Nobody is refused for the figure (a batch can still be refused as busy or too large for its time, uncharged) and the amount
is the one signed. The settlement is made at the run's settle point (`settleBeforeUpstream`, awaited
by `fetchOpenRouter` and each kit's upstream call), after the handler's own checks, so a buyer's
mistake is settled by nobody; a payment that does not settle there is answered the paywall's own
402 and nothing runs. After it, a 4xx/5xx IS charged: the receipt rides the final response, the
charged-failure and hang-up recorders book it owed with the note class `settle-first-failed`, and
the failure body says `charged: true`, `retry: "same-payment"`, the `transaction` and
`refundStatusUrl` (`src/settle-first-body.js`). The same payment sent again to the same route and
body (a credit kept by `src/idempotency.js`) is run with no settlement: its debt is held void
before the run (`voidOwedForServe`), kept void when served, owed again otherwise; a hold whose run
never ended is reopened by the held-claim sweep. At most two resends per payment
(`SETTLE_FIRST_MAX_RESENDS`), each one not served counted like an unsettled run (one refused before anything ran is given back); a third is
answered 402 `resend_limit_reached` with the refund status: nothing runs and nothing more is charged
(`charged: true`, `refundOwed: true`: the one charge is owed back). A row of the class still owed is repaid by the
human-run `refund.yml`, like every other owed row; nothing repays it on a schedule. An `upto` or Circle Gateway batched payment the
plan names is answered the route's own 402 with the exact accepts first, uncharged (option A).
Never settled first: a Tempo push, card, credits, a first-call allowance grant. A new paid upstream call on
a listed route goes behind a settle point, and a route joins the list only with a test that reads
its settle call before its upstream call (`scripts/test-settle-first.js`). Public copy that says a
failed call is not charged carries the shared sentence (`src/settle-first-copy.js`).
A buyer whose connection closes before the first response byte is not settled while the
run holds a hang-up forgiveness ticket (`src/hangup-forgiveness.js`: reserved when the
handler starts, priced at the charge, against a per-wallet, per-IP and service-wide budget
that a paid success never resets): an onBeforeSettle hook aborts with
`client_disconnected`, the Tempo broadcast and the Stripe capture make the same check first,
and credits release the hold. Without a ticket, for a Tempo push credential (finalized
before the handler) and for a close during the settle call itself, the charge goes through
and `src/hangup-settlement.js` books it as owed. The settle-sent mark is a refusing hook
(`src/x402-hook-guard.js`): a throw cancels the settle (`settle_mark_failed`), so a charge is
never booked as a forgiven hang-up. The budget never refuses service. A route
whose effect outlives the answer never takes a ticket (`hasLastingEffect`: the memory writers,
`attest`, `feedback`, the route-execute tiers, `seller-payability`); add a new one there.
A payer's first hang-up in the window is forgiven at any price under the service-wide budget
when its payer and IP keys hold nothing in flight or abandoned; later ones meet the per-key
budget. Refunds stay human-run (`refund.yml`, dry run first); any buyer's owed row reads
`refundsOwed=owed` on `/api/gateway-status` past a short grace (a card report refund that could
not be sent, `owedRefunds` in `src/human-checkout.js`, folds into the same word), and the status Worker and
heartbeat page on it under one issue that closes when nothing is owed.

## Path-scoped rules, skills and reviewers
Subsystem detail lives in `.claude/rules/`, and each file loads only when a file matching its
`paths:` list is read: `payments.md` (gates, settlement, facilitators, breakers, price floors,
replay and idempotency, 402 bodies), `index-router.md` (seller index, submissions, parts and tool
cap, paywall probe, router, route-execute and its buyers), `gateway.md` (LLM gateway, metering,
model catalog, report products), `ops.md` (state database, scheduled loops, drain and containment,
monitors, backups, status, live view, workflows and workers), `identity-telemetry.md` (wallet sessions, Web Bot Auth, PostHog LLM and error events), `cdn.md` (CDN and client address,
async jobs and sync windows, large bodies, outbound fetches), `media.md` (OCR, PDF, Office and
media workers), `mcp.md` (connector modules, front door, shareable answers). Read the matching
file before changing a subsystem it names. The batch procedure, and the one definition of the
pre-merge gate (who owns each check, in what order), is the `/batch` skill
(`.claude/skills/batch/`); the gate's reviewers are `.claude/agents/*-reviewer.md`.

## Environment
Configuration and secrets are set on Railway (and, where a workflow needs them, as GitHub
Actions secrets), never in the repo. Rollout switches are generally "key present = feature on"
(for example `MPP_SECRET_KEY`, `TEMPO_API_KEY`, `STRIPE_SECRET_KEY`, `OPENROUTER_API_KEY`,
`X_BEARER_TOKEN`). `STOCK_DATA_PROVIDER` (`off` default, `databento`) selects the stock data adapter
(`src/tools/stock-provider.js`); it is active only with its own key, else the stock tools and packs are unlisted. `KALSHI_TOOLS=on`
(`src/kalshi-switch.js`) lists the Kalshi tools; unset, they are unlisted and answer 503. `COMPANIES_HOUSE_API_KEY` set = the five uk-company tools are listed; unset, they are unlisted and answer a free 503 (`src/companies-house-switch.js`). `CONTRACTOR_REPORT=on`
(`src/contractor-report-switch.js`) offers the federal contractor report; unset, it is unlisted, unsold and answers 503. `FORM_INBOX=on`
(`src/form-inbox-switch.js`, with `FORM_INBOX_KEY`) offers hosted form inboxes, paid from a credits key with a proven email only; `closing` keeps owner reads and deletes; unset, the tool is unlisted, unsold and every form inbox route answers 503; `FORM_INBOX_MAX` (default 500) caps the inboxes the server holds, `FORM_INBOX_MAX_PER_OWNER` (default 20) those one credits key holds, and `FORM_INBOX_DIR` (unset = `form-inbox` under the data root) holds them on a build with no state database. `HEIC_DECODE=on`
(`src/heic-switch.js`) decodes HEIC photos for the image tools when the optional decoder package is installed; unset, no HEVC decoder runs, a HEIC photo
answers 415 and no listing or changelog line offers HEIC (image-exif reads its EXIF either way). `CREDITS_PERSONAL_US=on` (`src/credits-sales.js`)
sells credits for personal use to US buyers; unset, credits are sold for business and builder use only. `CREDITS_PERSONAL_ALL=on` (with it)
offers personal use everywhere outside sanctioned regions, with Stripe Tax computing the tax inside the price at checkout; unset, personal use stays US only. `LINK_IDENTITY_PERK=on`
(`src/link-identity.js`) lets a verified Link agent attestation token claim the first-call allowance under its own per-address count; unset, the header is not read or moved and no surface mentions it. `CREDITS_STARTER_BALANCE` (a runtime switch,
`src/feature-flags.js`; on by default, `off` turns it off; `src/credits-starter.js`) gives a one-time $0.25 starter balance
of promotional credit at a first email sign-in on the credits connector, while credits are on sale and `MCP_OAUTH` is on:
once per mailbox ever, per client address and per network within windows, and a $2 service-wide day total, in one shared
document; never at `/mcp/claude` or to an email holding a key. Its debits book no sale (no `onDebit`; stats `starter`),
and it is never refunded, topped up, wound down or moved to a campaign. `CREDITS_PROMO_CODES=on`
(`src/credits-sales.js`) lets the credits checkouts take a Stripe promotion code (made in the dashboard) while credits are on sale; money figures follow the amount paid. `CREDITS_CRYPTO=on` (`src/credits-sales.js`) lets those checkouts offer the Stripe account's stablecoin method and every surface that says how credits are bought says card or crypto (USDC); unset, the checkouts exclude it and the copy says card; on, it is withheld on a checkout the CDN places in New York and on one for an account with a balance billed there (`src/credits-crypto-region.js`), and a refund of a payment made with it waits for the operator's approval (`.claude/rules/payments.md`). `CREDITS_MPP_PURCHASE=on` (default off; `creditsApiPurchaseOn`, `src/credits-sales.js`) serves `POST /api/credits/purchases`: one fixed pack added to an existing business credits key, paid in stablecoins on Tempo over MPP (`src/credits-purchase.js` and its `-route`, `-wiring`, `-screen`, `-copy` modules; rules in `.claude/rules/payments.md`). `AWS_MARKETPLACE_LISTING_URL`
(`src/aws-presence.js`; an https address on aws.amazon.com under `/marketplace/`) names the public AWS Marketplace listing: set, while the /aws gate is on, `/aws/start` is indexed and links it, and the pay surfaces link `/aws/start`; unset or unusable, none of them names it. `UPSTREAM_KEY=on`
(`src/upstream-key.js`) turns bring your own key on; unset, no route takes a key and no surface mentions it. `PAID_ANSWER_CONTRACT=on`
(`src/paid-answer-contract.js`) states and enforces the listed tools' answer contracts; unset, no 402, connector answer or handler changes. `COINGECKO_API_TIER` (`demo`, the default, or `pro`) picks the CoinGecko
host and key header for `COINGECKO_API_KEY` (`src/tools/coingecko-endpoint.js`, the only file
that names them): a paid key needs `pro`, and a keyless call uses the public host whatever the
tier. `OPEN_METEO_API_KEY` present = the weather tools read Open-Meteo's keyed
hosts; unset = its public hosts. `EVM_CHAIN_BOARDS=on` (`src/evm-chain-boards.js`) reads, at the board slots, 7-day per-call
USDC transfers into indexed sellers' payout addresses on every EVM rail other than Base for the
/x402-stats per-chain split; unset, those chains read `counted: false` and no chain read is made. Its
reading is the state database row `evm-chain-boards.json`, else `EVM_CHAIN_BOARDS_FILE` (default
`/data/evm-chain-boards.json`). A ranked chain (`RANKED_EVM_CHAINS`: Celo) is read at the same slots whatever
`EVM_CHAIN_BOARDS` says and its sellers are ranked on /leaderboard and `/api/leaderboard?chain=celo` like Base's (the
scan's rows, kept beside its counts); `CELO_BOARD=off` stops it (unset = on). `RESEARCH_SUBQUESTION_RERANK` (a runtime switch, `src/feature-flags.js`; on by
default) ranks research-pro's and research-max's sources per sub-question and takes turns across them;
off, every source is ranked against the question. Per-variable notes and thresholds live in `CLAUDE.local.md`. The backup
bucket credentials (`BACKUP_S3_*`) live on Railway only, shown by `railway bucket credentials` and pasted by the operator
into the service variables, never in Actions: the deploy job's variable upsert must not name a
variable whose source of truth is Railway (`scripts/test-ci-secretless-install.js`). The same holds for the
vault's: the agent402 service holds the vault bucket's READ-ONLY credential as `BACKUP_VAULT_S3_*`; the
backup-vault service holds the backup bucket's READ-ONLY credential as `BACKUP_SOURCE_S3_*`, the vault's
read and write one as `BACKUP_VAULT_S3_*`, and `BACKUP_ENCRYPTION_KEY`.
`PRIVACY_EU_REPRESENTATIVE` and `PRIVACY_UK_REPRESENTATIVE` (JSON: name, address, email, optional
since) name our data protection representatives on `/privacy` and `/dpa` (`src/privacy-representatives.js`):
unset prints nothing (never a placeholder) and the operator view of `/api/gateway-status` reads
`privacyRepresentatives` attention.
The direct inference upstream's daily spend alarm reads `DIRECT_UPSTREAM_DAILY_ALERT_USD`
(Railway; `0` or `off` turns it off; `src/direct-upstream-spend.js`): an alarm only, it never
refuses, caps or reroutes a call.
`BATCH_JOBS=on` (`src/tools/batch-kit.js`) lists `batch` (`POST /api/batch`: one fixed-price JSON tool on many inputs for
one payment, quoted up front as the tool's list price times the inputs, answered whole; a failed one is not charged, or is owed back when its payment settled first); unset, it is unlisted and
answers a free 503. `BATCH_MAX_ITEMS` (default 20, at most 100) is the most inputs one call takes; a call of at least
`BATCH_DISCOUNT_MIN_ITEMS` (default 10) inputs is quoted `BATCH_DISCOUNT_BPS` (default 1000) off each input, except a slug in
`REFERRAL_SLUGS`, which is batched at list price.
`X_REPLY_WATCH=on` (`src/x-reply-watch.js`, with `X_BEARER_TOKEN`) reads the replies to our own X posts once a day for the
operator; unset, nothing is read and /privacy says nothing of it (on, /privacy prints its item, and its date moves to the day the switch was turned on, `src/legal-switch-days.js`).
`EVM_VALIDITY_FLOOR` (`src/evm-validity.js`; unset = `enforce`, a FREE_MODE server `log`) refuses, 422 before the run
and uncharged, an EVM authorization signed too short for a route's measured run; `log` only logs it, `off` skips it.
The floor never exceeds a stock client's window less a minute, so a standard client passes on every route.
A batch call of several inputs is held to a short floor of its own, read from an EVM authorization or a Stellar entry
(`src/stellar-validity.js`); a caller's deadline or a short-lived rail's window shortens its run and refuses nothing.
`LLM_STREAM_MAX_MS` (`src/tools/llm-gateway-kit.js`; default 180000, a value can only lower it) is a streamed model answer's
overall limit; a stream it cuts ends with a `stream_time_limit` frame and is charged only for what it delivered
(`src/stream-cap-cut.js`: the delivered usage is the usage frame's cost, else the prompt plus the delivered answer text at the
cost table's rate, `deliveredUsageEstimateUsd`; credits, upto and a card capture take it, a card at least its minimum; any other
rail books the rest owed, on the held row of a settle-first resend too; with neither figure the call is charged as signed, never zero).
`CF_WEB_ANALYTICS_TOKEN` (`src/cdn-rum.js`; a site token, anything else is off) serves the CDN's cookieless page-speed beacon
through a first-party loader (`assets/js/cdn-rum-loader.js`) that loads it only when the never-cached `/api/consent-region`
answer names a country outside the asked-first region (and no European time zone, Global Privacy Control or stored "No
thanks"); pages stay the same for every country, so the CDN may keep them; never on a bearer-link or operator page. Unset,
no loader, no beacon host in any policy and no /privacy sentence. The edge's automatic injection stays off: it would reach Europe.
`SPONSORED_LISTINGS=on` (`src/sponsored-switch.js`) turns sponsored listings on; unset, no surface adds an ad row and no
copy mentions ads; `SPONSORED_LISTINGS_FILE` (unset = memory) holds the campaign document on a build with no state database.
`SPONSORED_ADDRESS_DAILY_MAX` (default 3; `src/sponsored-listing.js`) is how many sponsored first calls one client address takes
per UTC day, counted in the claim's one update under a keyed digest of `limiterKey(req.ip)` (an IPv6 /64 is one address); past it,
or with no readable address, the call is paid as usual.
`CDP_ONRAMP_PROJECT_ID`, `CDP_ONRAMP_API_KEY_ID` and `CDP_ONRAMP_API_KEY_SECRET` (`src/onramp-session.js`; an
Onramp-only key, never the settlement key) turn the Onramp link route on, all three or nothing; unset, the route is not
registered and /privacy, /terms and /changelog say nothing of it. `X402_OWNERSHIP_PROOFS` (`src/ownership-proofs.js`;
unset = none served) is a comma list of origin signatures; one that does not verify is not served.
`CREDITS_OPS_COUNTS_FILE` (`src/credits-ops-counts.js`; unset = a file under the data root) holds the credits usage
counts on a build with no state database.
`OWN_CREDITS_KEY_IDS` (credits key ids, never keys) and `OWN_CARD_EMAILS_SHA256` (digests of trimmed,
lower-cased checkout emails) book our own credits and card purchases internal at record time,
in the sales ledger and, for credits calls, `/api/stats` (`src/own-sales.js`; unset = every buyer
outside); ledger rows booked before a listing are marked by `POST /__operator/sales/mark-own`
(preview unless `confirm: true`; card rows by `paymentIds`). The stats store keeps aggregates with
no key, so earlier calls stay counted there.
`FUNDING_RUNWAY_DAYS` (default 3; `src/funding-runway.js`) is how far ahead the operator view's
`fundingRunway` word looks: `low-soon` when a wallet's fitted spend reaches its low-water line in that time.
`FACILITATOR_HOST_KEYS` (Railway; unset = none; `src/facilitator-host-keys.js`) is a comma list of `host=key`: every request
this server makes to an x402 facilitator (verify, settle and `/supported` on every client, the settle fallback chain and the
Solana listed facilitator included, and the facilitator health and gas reads) whose URL host name equals a listed host, in any
case and never by suffix or subdomain, carries `x-api-key: <key>` and never follows a redirect (a 3xx is a facilitator failure);
a client that sends its own x-api-key keeps it. Every client
is built from `FacilitatorClient` there, never the stock one (`scripts/test-facilitator-host-keys.js`). The key is never printed:
a malformed entry warns at boot by position only, and a listed key a facilitator echoes is scrubbed from its answers and the
diagnostics log.
`X402LIST_OWNERSHIP_TOKEN` (Railway; unset = off; `src/x402list-token.js`) is served by `GET /.well-known/x402list.txt`
as one line of text/plain, no-store, for a listing directory's ownership check: unset, empty, over 200 characters or
holding a line break answers 404, and the value is never logged.
`FUNDING_WATCH_ADDRESSES` (Railway; unset = off; `src/funding-watch.js`) adds wallets the server does not
spend from (the scheduled paid checks' wallets) to that runway, read by public address only: a comma list
of `label:chain:address:lineUsd` (chain `base` or `tempo`). No key for a watched wallet is ever set on the server.
`BUYER_ORIGIN_SOURCES` (Railway; unset = off; `src/buyer-origin.js`) is a JSON array of at most 20
`{label, hosts, userAgents}`: a paid usdc or credits sale whose Referer or Origin host or User-Agent matches keeps
only that label (else `direct`) in the ledger's `buyer_origin` column, counted per origin on
`/__operator/sales-by-origin.json` beside `marketplace`, `aws` and `connector`, which are read from the row itself.
Labels and hosts live only in the variable; a malformed value is refused at boot and nothing is kept.
`ANSWER_PRICE_FLOOR_USD` (unset = the list price; `src/tools/search.js`) is the web answer route's price floor,
read at boot: a floor above the list price raises the catalog price to it (then regenerate the pack prices,
`scripts/pack-prices.js`, for packs that call it); unset, at or under the list price, or malformed, the list
price stands. The route's per-call usage record (`src/answer-usage.js`: counts only, never buyer content) is
read on `/__operator/stats` (`upstreamCalls.brave.answerFloor`); it lives in the state store, or in
`ANSWER_USAGE_FILE` on a build with no state database.
`SELLER_FREE_PREVIEW=on` (`src/seller-free-preview-copy.js`; unset = off) lets a listed seller with its owner proof name one
free address on its own host, shown as a labeled link after it passes its check; unset, naming a link is not read,
no address is read or shown, and /sell, /llms.txt, /openapi.json and /crawler say nothing of it; links already held can still be removed by their owner, are deleted about 7 days later by the pass that keeps running, and keep the /privacy item printed until then (`src/seller-free-preview-legal.js`). `SELLER_FREE_PREVIEW_FILE` holds
the links on a build with no state database.
`BLOCKING_DOMAINS=on` (`src/blocking-domains.js`; unset = off) records the registrable domain and reason of each page
a catalog tool's final answer marks blocked; the list is operator only (`GET /__operator/blocking-domains.json`, a 404
without the token) and no public surface names it, since a caller chooses the page it asks for; off, nothing is recorded.
`BLOCKING_DOMAINS_MIN_CALLERS` (default 3) separate callers list a domain; callers are counted by salted digests
(the salt from `BLOCKING_DOMAINS_SALT`, else the service's shared secret, rotated every 30 days) dropped once the
count is met; `BLOCKING_DOMAINS_MAX_ENTRIES` (default 5000) bounds the store; `BLOCKING_DOMAINS_FILE` holds it on a
build with no state database (`scripts/test-blocking-domains.js`).
`RECEIPT_LOG=on` (`src/receipt-log-switch.js`; unset = off, and it needs `RECEIPT_SIGNING_KEY`) keeps the receipt log: unset, nothing
is recorded, none of its routes exists and no page or document names it; turned on, the log starts with the next UTC day.
`RECEIPT_LOG_CLOSE_GRACE_MINUTES` (default 15) is the wait after a UTC day ends before its tree is built,
`RECEIPT_LOG_MAX_LEAVES_PER_DAY` (default 250,000) the most receipts one process adds to a day, and `RECEIPT_LOG_DB` the SQLite file on
a build with no state database; a day's hashes are deleted after `RECEIPT_STORE_DAYS`, with its receipts. The on-chain copy of a root
is not a server setting: it is the repository variable `RECEIPT_LOG_ONCHAIN=on` read by the daily job, off by default. The log's
/privacy item prints while the switch is on, or off with hashes still held, under `RECEIPT_LOG_LEGAL_DATE` alone.
