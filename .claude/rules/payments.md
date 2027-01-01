---
paths:
  - "src/payments.js"
  - "src/sponsored-listing.js"
  - "src/wallet-pay.js"
  - "assets/js/wallet-pay.js"
  - "src/seller-ads*.js"
  - "src/charge-waiver.js"
  - "src/mpp-*.js"
  - "src/x402-*.js"
  - "src/payment-*.js"
  - "src/*settle*.js"
  - "src/hangup-*.js"
  - "src/receipt-signing.js"
  - "src/receipt-post-quantum.js"
  - "src/receipt-log*.js"
  - "src/replay-*.js"
  - "src/network-floors.js"
  - "src/paid-price.js"
  - "src/credits.js"
  - "src/credits-sales.js"
  - "src/credits-coverage.js"
  - "src/rails.js"
  - "src/rail-decimals.js"
  - "src/bnb-rail.js"
  - "src/idempotency-store.js"
  - "src/idempotency-large.js"
  - "src/composite-spend-guard.js"
  - "src/circle-*.js"
  - "src/robinhood-*.js"
  - "src/cashcat-*.js"
  - "src/non-dollar-assets.js"
  - "src/referral-*.js"
  - "src/aws-marketplace-gate.js"
  - "src/run-ceiling.js"
  - "src/tools/fetch-guard.js"
  - "src/tools/kit.js"
  - "src/tools/gov-kit.js"
  - "src/tools/data-kit.js"
  - "src/tools/geo-kit.js"
  - "src/tools/weather-kit.js"
  - "src/tools/macro-kit.js"
  - "src/facilitator-*.js"
  - "src/stellar-confirm.js"
  - "src/tempo-confirm.js"
  - "src/tempo-currencies.js"
  - "src/svm-funding-refusal.js"
  - "src/svm-structure-check.js"
  - "src/avm-*.js"
  - "src/first-call-allowance.js"
  - "src/returning-wallet.js"
  - "src/upstream-key.js"
  - "src/lightning-*.js"
  - "src/l402.js"
  - "services/lightning-wallet/**"
  - "src/sale-repeats.js"
  - "src/sale-repeats-correction.js"
  - "src/sale-source.js"
  - "src/push-refusal-body.js"
  - "src/unpaid-quote-budget.js"
  - "scripts/test-challenge-size.js"
  - "scripts/test-bazaar-contracts.js"
  - "facilitator/**"
  - "src/sanctioned-regions.js"
  - "src/sanctions-events.js"
  - "scripts/fund-*.js"
  - "scripts/drain-burner.js"
  - "scripts/gateway-withdraw.js"
  - "scripts/refund-run.js"
  - "scripts/canary-*.js"
  - "scripts/paid-canary.js"
---

# Payments: gates, settlement, facilitators, breakers

Loaded when a payment-path file is read. The settlement-ordering rule in the root
`CLAUDE.md` governs everything here.

- **Recipient addresses come from configuration, never from explorer history.** A wallet's
  explorer history holds lookalike addresses an attacker sent from (address poisoning: same first
  and last characters as an address we pay; seen on the CI burner, nothing lost). Every script,
  workflow or service that moves money takes each recipient from an environment variable, a
  secret, a committed constant or a record we signed, and a person copying an address for a
  transfer copies it from the same place, never from a transaction list.
  `scripts/test-address-sources.js` fails a file that moves money and reads an explorer's address
  history API or an RPC provider's per-address transfer history.

- **One settlement, one sale:** a Solana settlement signature stands behind one sale
  (`src/sale-repeats.js`). The ledger's writer does not write a second sale under one (file and
  database modes, the dead-letter replay included; counted on `/__operator/sales.json`
  `settlementRepeats`), and every statement in `src/sales-ledger.js` that names the paying,
  counted or buyer rails carries `ONCE_SQL` (or reads `WINDOW_PAGE`), so a repeat row already on
  the books is in no count or sum (`scripts/test-sale-repeats.js` compares every reader on a file
  with and without repeat rows; add a new summing reader to its READERS). The rule is not an EVM
  hash's, a card invoice's or a private-rail transaction's: each can stand behind several sales.
  `scripts/sale-repeats.js` lists stored repeats (dry run by default); its `--apply` is the
  owner's call. The same read and correction (`src/sale-repeats-correction.js`) run on the
  server's own ledger at `GET /__operator/sale-repeats.json` (counts, dates, tools and held-back
  reasons; never a payer or a settlement id) and `POST /__operator/sale-repeats/apply`
  `{"expect": <rows>}` (409 unless `expect` is the count a read now finds; one transaction under
  the lease `sale-repeats-apply`; attested or feedback-named rows held back; a second call moves
  nothing; `scripts/test-sale-repeats-routes.js`).
- **Idempotency:** opt-in `Idempotency-Key` (and x402 `payment-identifier` as an alias), bound
  to credential + route + query + body, committed only after a settled 200. With no explicit key, an
  x402 EVM payment's identity (network, signed payer, nonce; `paymentNonceIdentityOf`) is the
  implicit key, so a re-sent signed payment is served from its first answer (`X-Replayed-Answer: 1`,
  no handler, no settle, no sale), except on a `hasLastingEffect` route, an identity-bound route
  (a settled header can be rebuilt from chain data) or a streamed call. A paid JSON 200 kept under
  that implicit key, and its replay, carry the `KEPT_ANSWER_HEADER` notice (`src/idempotency-limits.js`;
  set at the final `writeHead`, so never on a 402, a keyed, credits or proof-of-work call, a file or a
  stream; it changes no body, charge or settlement; `scripts/test-idempotency.js`); the store
  (`src/idempotency-store.js`) is Redis-shared across replicas. An answer is kept up to `IDEM_MAX_BODY_BYTES` (96 MB, at or
  above every route's largest JSON answer, held there by `scripts/test-idempotency-large.js`); past
  `IDEM_INLINE_MAX_BYTES` (1 MiB) it is a private file on the serving container's disk and the store holds a
  reference (`src/idempotency-large.js`: files under `IDEM_LARGE_DIR`, default `agent402-idempotency-answer-cache`
  under the data root (`src/data-root.js`), whose name keeps "cache" so the file backup leaves it out;
  `IDEM_LARGE_DISK_MAX_MB` 2048, `IDEM_LARGE_MEMORY_MAX_MB` 96 in flight for writes; a replay is sent from its
  file in slices under `REPLAYS_HELD_MAX_BYTES`, at most a quarter of it per client address; a
  read past that answers 503 `idempotent_replay_busy`, never a second run; another container finds no file and
  takes the normal path). The reference is kept under the answer's key plus `:large`, never the answer's own
  key, so a build without large answers (a rollback, a deploy's overlap) finds a miss, never the reference as a
  body (`scripts/test-idempotency-large-rollback.js` runs the base build's middleware). **Durable copy** (`src/idempotency-durable.js`,
  on only with `IDEM_LARGE_S3_ENDPOINT`, `_BUCKET`, `_KEY_ID`, `_SECRET` all set, `REDIS_URL` and not `IDEM_LARGE_DURABLE=off`; unset, nothing
  below runs and the path is the one above): the file is written and served locally as before and a copy goes behind the answer to a
  bucket of its own (never the backup bucket), AES-256-GCM under a random key per object that lives only in a marker in the replay store
  (the answer's key plus `:large:durable`) with the answer's remaining life; a container with the reference and no file reads the copy
  back to its own disk, checks tag, length and sha256, and serves it through the same path; a bucket that does not answer reads busy
  (503 `idempotent_replay_busy`), never lost; every process sweeps `kept/v1/` for objects past their time, and the bucket carries a
  one-day lifecycle rule. The signer is `src/s3-wire.js`, shared with the backup (`IDEM_LARGE_S3_ADDRESSING` path or virtual). **A kept
  answer lost anyway** (the read path says so: no file, and no copy that can ever be read; only with a durable copy configured) is booked
  at the repeat as owed and held for review (`lostAnswerDebt`, note `held for review: kept answer lost ...`, one row per payment on the
  ledger's evidence key), also for a keyless signed payment's large JSON answer; before the row is written the charge is put where every
  later send reads it (the reference's stored form through `reshell`, the note for a file), so a process that still holds the file, this
  build or the one before, names it to `onReplay` and the debt is voided before the answer goes out
  (`scripts/test-idempotency-durable.js`). The public word for that row is `held`, never `owed`: the refund lookup and the payer's own
  listing read it from the row's class (`publicRefundStatusOf`, `src/refund-status-word.js`: an `owed` row whose `hangupReason` is
  `kept answer lost`), so they say no more than the 409 ("recorded and held for review, and has not been paid"); the row itself stays
  `owed` (the operator's list, the refunds-owed alarm, the refund run's review hold), and is never `blocked`, which is blocked property.
  **An answer cut short and asked for where it is not held** (a keyed call)
  follows the same order when the cut answer was kept: a kept file's charge goes on its note first, JSON kept by reference (`ref` on
  its note) has its reference restated as charged first, and a mark the shared store did not take books nothing (`bookCut`); an answer
  kept nowhere is booked as before (class `answer cut and not kept`, owed, not a review hold), and so is one from a build that
  did not record `ref`, unless the mark tried for it finds a kept copy. The debt of a kept answer is always held for review: a holder
  that read its copy just before the mark may still send it. The 409 says what the ledger row that stands says (`bookAs`).
  **The copies' bucket is never a backup's:** settings whose endpoint and bucket are those of `BACKUP_S3_*` or `BACKUP_VAULT_S3_*` (host
  case, trailing slash, default port, path or virtual addressing, or a bucket already in the endpoint's host) make no copy, and the
  store says why once at boot, with setting names only (`durableRefusalOf`). Replays are counted per slug on
  `/__operator/tool-failures.json`. A claim is renewed while its run is in flight and released when
  the run ends; `IDEM_INFLIGHT_MAX_MS` (default 2 hours, at least 1000) bounds how long one is held
  for a run whose response never ends (`src/idempotency-store.js`).
- **Credits holds:** a credits hold is debited on a final success (200 to 399, the answers x402 settles: `src/chargeable-answer.js`, `scripts/test-chargeable-answer.js`) and released otherwise; one whose buyer
  left before the first byte is decided when the response ends, and one nothing ends is released after
  `CREDITS_ABANDONED_HOLD_MS` (default 10 minutes). A running request keeps its hold fresh against
  that sweep for at most `CREDITS_HOLD_REFRESH_MAX_MS` (default 6 hours, never under the abandoned
  window) (`src/credits.js`).
- **Connector grants on the credits gate:** the gate's `grantOf` (`loopbackGrantOf`, `src/mcp-loopback.js`)
  names a connector grant (`src/mcp-oauth.js`) only on the connector's genuine loopback, from a one-call
  handle the connector opened; such a request holds by key id (`authorizeGrant`) under the grant's daily
  cap, kept on the key's own record (`grantDays`, today only) so the cap is checked under the same lock
  as the balance on every replica. Every grant hold is named (`holds[id].g`): its settle adds what the
  debit took to the day, a release or sweep gives the hold back. A grant on an unpriced route is a 402,
  never served free; identity-bound and third-party routes are refused as for a key; a `frozen` or
  disabled key refuses (`reason` frozen or disabled), and the cap answers `reason: daily_cap`.
- **Credits debts:** an owed row on network `credits` goes back on its key's balance by
  `POST /__operator/credits/repay` (`{ id }` is a dry run, `"live": true` repays; `src/credits-repay.js`), once per
  debt: the key's record names each debt repaid to it, in the write that moves the money. Never on a schedule.
- **Credits indexes:** `CREDITS_INDEXES` (default on; `off` leaves the build to an operator) builds the prepaid credits lookup indexes in the background (`ensureCreditsIndexes`, `src/credits.js`).
- **Credits index delay:** `CREDITS_INDEX_DELAY_MS` (default 60000, 60 s) is how long after the credits store's first load that build starts.
- **Credits ceilings in code:** `CREDITS_BALANCE_MAX_USD` and `CREDITS_DAILY_MAX_USD` may only lower
  their limits: `src/credits-sales.js` clamps them to `CREDITS_BALANCE_CEILING_USD` ($1,000 a key) and
  `CREDITS_DAILY_CEILING_USD` ($5,000 a buyer a day) whatever the variables say
  (`scripts/test-credits-sales-gate.js`).
- **Start choices:** `src/credits-start.js` (and `assets/js/credits-start.js`) draws "What do you want to get done?" on
  `/credits/thanks` and, while a balance has few calls, `/credits/account`: six fixed examples, each dropped when its tool
  is not listed, configured or credits-paid at a fixed price. A run (`POST /credits/account/start/run`, session and
  same-origin) goes through the credits gate by key id over the loopback, at most at the price the button showed, once per
  press id, booked `http`. `/start/pressed` counts the button per day and reads no session. The purchase email links the
  six; a link runs nothing (`scripts/test-credits-start.js`).
- **What a credits pack covers:** `src/credits-coverage.js` counts each pack's lines, the `/credits` picker's answer
  (a GET form answered in the page, the same answer `assets/js/credits.js` gives as boxes change) and a balance's
  calls left from the catalog's list prices. A job's representative is its first candidate that the catalog lists
  (a switched-off tool is not in it), that this server can serve (`setCoverageReadiness`, set in server.js: the
  model-backed ones need their provider key), that credits pay and that has one fixed price; a job with none is left
  out of the lines, the picker and the agent surfaces (`/api/pricing` `credits.packs[].covers`, payment.info
  `credits.packsCover`, llms-full.txt) (`scripts/test-credits-coverage.js`).
- **Packs offered:** `CREDIT_PACKS` (`src/credits.js`) runs $2 to $100; `sellablePacks` offers a pack only while it fits
  both `CREDITS_BALANCE_MAX_USD` and `CREDITS_DAILY_MAX_USD`, so the $100 pack is listed and sold only when both are 100
  or more. Every pack is bought on the same checks; the card-testing guards are the checkout limiter (which also covers
  `/credits/account/buy` and `/top-up`), card authentication on every payment, the failed-payment holds per client and
  card, and the review signals the private table lists.
- **Credits key balance cap:** `CREDITS_BALANCE_MAX_USD` (default 100, the largest pack;
  `src/credits-sales.js`) is the most one key may hold: every purchase issues a new key, a pack above
  the cap is not offered, a checkout for it is refused, and a paid session above it is refunded in full
  with no key issued. `POST /api/credits/refund` (the key as Bearer) refunds a key's unspent balance
  and disables it; it is served only while `CREDITS_SALES` is on.
- **Promotion codes and non-card payments on credits:** `CREDITS_PROMO_CODES=on` (default off; read only while credits are on
  sale, `creditsPromoCodesOn`, `src/credits-sales.js`) sets `allow_promotion_codes` on the pack and top-up checkouts (codes are made in
  the Stripe dashboard, never in code; off, the session is the one a build without it sends). A discounted payment keeps `cents` as the
  money paid (`paidCentsOf`: the session's `amount_total` when under the price) and `creditCents` as the credits loaded, plus the code's
  id (`promo`): the pack sale row and every debit's sale row are booked at the paid share (`bookedMicroOf`), and every refund, Stripe
  refund and lost dispute moves credits at the price paid for them, never more money than was paid (`refundPlan`, `creditMicroForMoney`).
  A session a code took whole completes `no_payment_required` with no payment: it issues through the same claim, books $0, refunds $0,
  and a refusal of it is claimed with nothing owed. A payment made with stablecoins has no card: the paying wallet's keyed digest
  (`wallet_<tag>`, an EVM address lowercased first, any other exactly) stands in for the card fingerprint, its card country reads ""
  (so personal use is refused), and Stripe returns its refund as stablecoins to the paying wallet. The server never sends that refund
  by itself (`chargeIsStablecoin`, `src/credits.js`): a holder's request marks the part `approval: "owed"` and answers pending with
  `awaitingApproval`, a refused purchase is recorded with the outcome `approval`, and both read `creditsRefunds=owed` at once and are
  listed on `/__operator/credits.json` (`refundApprovalsOwed`, `refusalsAwaitingApproval`). It is sent only inside a request the
  operator makes: `POST /__operator/credits/refund-approve {keyId, live: true}` (`approveRefundRequest`),
  `POST /__operator/credits/refusal-refund {session, live: true}` (`approveRefusalRefund`), the wind-down pass and a fraud review
  approved with `live: true` (`POST /__operator/credits/fraud-refund` sends the card shares as before and holds a stablecoin share
  without it); each screens the paying wallet again, and without `live: true` the two routes answer what waits and send nothing, from
  the lookup the live call makes (`refundApprovalPreview`, `refusalRefundPreview`: a session the live call would refuse, a card
  payment or one that cannot be read or screened, is refused the same way). A send that fails is owed and needs an approval again,
  and so does a refund Stripe answers `failed` or `canceled`; one it answers `pending` or `requires_action` is recorded refunded
  with `refundStatus` in the answer, since no webhook follows a refusal's refund. An approved refusal
  is one refund across servers: its send carries an idempotency key made from the session and the row's stamp, a failed send is written
  `failed@<ms>` (a new stamp) and never over a row another server recorded refunded (`setRefusal` `unless`). A request that also holds
  a share not done for another reason answers `retryUsd` beside `awaitingUsd`, and the holder is told to ask again for that share. A
  claim's `refunded` is true only once the refund was sent, and the pages and the refusal email say "will be refunded" until then:
  in USDC once we approve it when the claim answers `awaitingApproval`, and no refund at all when it answers `held` (blocked property). A card
  payment is refunded as before (`scripts/test-credits-usdc-refunds.js`; on the database, `scripts/test-credits-pg.js`). Redemptions are listed on `/__operator/credits.json` (`promoRedemptions`) (`scripts/test-credits-promo.js`).
  `CREDITS_CRYPTO=on` (default off; read only while credits are on sale, `creditsCryptoOn`) is what offers that method: off, the pack
  and top-up checkouts send `excluded_payment_method_types: ["crypto"]`; every surface that says how credits are bought reads
  `creditsPayPhrase()` ("card", or "card or crypto (USDC)" while on), never a typed method (`scripts/test-credits-promo.js`).
  The method is withheld (`noCrypto`, the card and every other method stay, nothing refused or capped) on a checkout whose visitor the
  CDN places in a region on `CRYPTO_WITHHELD_REGIONS` (`src/credits-crypto-region.js`: New York, from `cf-region-code` on a request
  the CDN carried) and on a checkout, a new balance or a top-up, of a signed-in account one of whose balances is billed there: its own
  billing location (the state's code, the state spelled out, or the state its ZIP code is in) or the region code a top-up billed there
  left on the balance (`cryptoWithheld` on the key's record, set in `topUp`; the key keeps no other billing location of a top-up). An
  unknown location withholds nothing. The mark is written whatever `CREDITS_CRYPTO` reads (only the decision reads the switch), by a
  top-up that lands and by one refused and refunded on a balance the signed-in buyer holds; no answer to a buyer carries it,
  `reducedCreditRecord` drops it, and /privacy says so while credits are on sale. Turning the switch off stops the offer and that
  decision only: the mark, the approval rule for a stablecoin refund and `live: true` on `fraud-refund` stay.
- **Credits top-up from a wallet:** `CREDITS_MPP_PURCHASE=on` (default off; `creditsApiPurchaseOn` also needs credits on sale,
  `MPP_SECRET_KEY`, the state database, the shared store and the Tempo method) serves `POST /api/credits/purchases`,
  `GET .../{id}` and `GET .../setup` (`src/credits-purchase-route.js`): one fixed pack added to an existing key bought for
  business use, paid with a signed Tempo transaction (a pull; a transfer already sent is never credited). Off, the routes answer
  404 and no page, document or answer names them. A boot that finds the route closed and purchase records on file builds the
  same service selling nothing (`keptCreditsPurchase`): its sweeps still settle open rows and screen again, `GET .../{id}`
  still answers a purchase that exists to its own key, and the status word reads `attention` while an alarm stands. The key travels in `X-Api-Key` (or `Authorization: Bearer`, and then the
  challenge names `Payment-Authorization` for the credential). One purchase is one row in `credit_purchases`
  (`src/credits-purchase.js`): `settling` before anything is sent, then `credited`, `failed`, `refund_owed` or `blocked`; the row
  is written and the balance reserved before the broadcast, and the same `Idempotency-Key` returns the same purchase.
  A row ends `failed` only on what the chain says (`tempoPullOutcome`, `src/tempo-confirm.js`: `reverted`, or `absent` with the
  head block past the transaction's `validBefore`, read twice); an unread chain leaves it `settling` for the sweep. A transaction
  with no `validBefore`, or one later than the challenge's expiry plus a minute, is refused before it is sent, and so is one whose
  transfer does not carry this challenge's memo (`pullMemoBound`), so one transaction answers one purchase. A payment that
  lands and cannot be credited is booked owed in the refund ledger at the amount the chain shows, wire `mpp-tempo-credits`,
  and repaid by hand (`scripts/refund-run.js` class `credits-wallet-top-up`, one a payer a run). A transfer already sent against
  a purchase challenge is owed only when the chain shows it reached us and neither ledger already holds it, and it is read
  under the purchase's own claim (`refusedPush`), so the same transfer is never credited as a pull and owed as a push. The two
  records also meet in the purchase store: before credit the resolver reads the transaction's side record (one that is `watching`
  or `refund_owed` makes the purchase `refund_owed already_owed`), a side record is booked only after the purchase's own record
  and the sales ledger are read again (`sideClaim`: credited from it or sold by it closes the record, a purchase still settling
  makes it wait), and a side record or refund ledger that cannot be read credits nothing until the sweep can read it. The paying wallet
  and every signer are screened on both lists before the broadcast and before credit (`src/credits-purchase-screen.js`: a list
  missing or older than a day means no sale), and the wallets of keys that still hold wallet-bought credit are screened again
  when a list is refreshed (`blocked-credit` event, the key frozen `wallet-listed`). Wallet-bought credit is final: a refund
  request leaves it on the key, and a card refund or dispute never takes it, also once the card's own money is spent
  (`walletFinalMicro`). A revoke waits while a top-up settles and holds new top-ups off the key for 15 minutes
  (`REVOKE_HOLD_MS`). Under the wind-down every paying wallet of a key is screened before anything leaves it
  (`windDownWalletScreen`): one listed freezes the key and nothing is sent to the card or owed to a wallet, and an unread list
  sends nothing (`waiting`). Otherwise the unspent share of each wallet payment is booked owed under `<tx>:credits-refund` and
  its part closes once the ledger row is paid; a request handed back to the balance keeps a booked share on the ledger and
  returns an unbooked one. The route refuses a
  personal-use key, a key with no billing place, a key billed in New York (by code, name or ZIP) and a key whose holder has not
  accepted a terms version dated on or after the day the switch went on (a version dated that very day counts only when
  accepted at or after the moment it went on, `creditsPurchaseTermsCoveredAt`). It never answers a buyer 429 for paying: the paid
  retry of a purchase challenge passes the limiter, and a request refused before its purchase is known is counted. Counts, the 12-month totals by billing place, the cover view and the alarms
  are on `/__operator/credits-purchases.json`; `/api/gateway-status` carries `creditsPurchases` while the switch is on, and with it off only as `attention`; the
  paid canary's `credits-topup` leg buys the $2 pack onto `CANARY_CREDITS_KEY` (`scripts/canary-credits-topup-leg.js`)
  and the status Worker pages on `attention` or `missing`
  (`scripts/test-credits-purchase.js`, `-key.js`, `-chain.js`, `-refunds.js`, `-wiring.js`, `-surfaces.js`, `-pg.js`).
- **Personal-use credits (US only):** `CREDITS_PERSONAL_US=on` (default off; read only while credits are on sale,
  `creditsPersonalUsOn`, `src/credits-sales.js`) adds "Personal use (US only)" to the checkout's use question for a buyer the CDN
  places in the US; every other buyer's checkout is unchanged. A personal purchase or top-up without a US billing address and a card issued in the US
  is refunded in full and issues nothing (`refused-personal`). The answer stays on the key (`consent.use`, `buyerUseOf`; none is
  business) and a top-up keeps it. Whatever the switch, the gate runs a personal key's call inside `src/google-cloud-only.js`:
  Gemini requests name Google Cloud as their only provider, and one it does not serve is refused (the credits hold goes back), so a new upstream
  call that can name a Gemini model goes through `fetchOpenRouter` or reads that module (the decide service is told in the call: `googleCloudOnly`) (`scripts/test-credits-personal.js`).
- **Credits purchases:** a purchase is made signed in to `/credits/account` (`POST /credits/account/buy`,
  bound to that email; `POST /api/credits/checkout` answers 401 with the sign-in pointer). The balance page
  signs in with a six-digit code emailed with a link (`src/email-code.js`, shared with the connector: an HMAC
  under the asking browser's `a402_acct_code` cookie, single use, its own tries and a per-network lockout from
  the table's `mcpOAuth` bounds, counted before the compare); a pack chosen on `/credits` rides the sign-in
  (code or link) into the session and `session.json` names it once (`continuePack`). `/buy` binds the key's
  reveal to the buying browser: an `a402_reveal` nonce cookie (HttpOnly, Lax, `/credits`), its digest in the
  checkout's `credits_reveal`; a claim that mints a bound session without that nonce (the webhook) answers
  `claimed` and keeps the key sealed (`_reveals`, `REVEAL_KEEP_MS`), and `GET /credits/thanks/claim` with the
  nonce takes it once (a conditional delete on the row). An expired reveal is deleted by every take, by
  `sweepReveals` every `REVEAL_SWEEP_MS` and by the account sweep (`src/credits-account.js`). The connector sign-in
  (`src/mcp-oauth.js`) buys only once signed in by its emailed code, through the same `createCheckout` with that
  email and the client address). Every pack
  and top-up checkout requests card authentication and carries neutral digest tags (`ref_*`) on the
  payment, never an email, address or key. The purchase checks, the card review outcomes a charge is
  refused on (`chargeFlagged`), the automatic fraud-warning refund day total and the connector sign-in's
  limits live in a PRIVATE table (`src/credits-guards.js`: `CREDITS_GUARDS_JSON`, raw or base64, or
  `CREDITS_GUARDS_FILE`; format in `docs/example-credits-guards.json` with placeholders), with no defaults
  in code: without a complete table credit sales and the connector sign-in stay off
  (`creditsSalesEnabled` reads it), `creditsGuards` on `/api/gateway-status` reads attention only while
  `CREDITS_SALES` or `MCP_OAUTH` is set and the table is missing or incomplete (ok otherwise), and the sign-in's routes answer a generic 503. Counts are
  kept in the shared store; a refusal is always `PURCHASE_REFUSED`, which never names the check. A
  paid session a check refuses (or a flagged charge) is refunded in full on its own payment with no key
  (`refused-review`). `CREDITS_DAILY_MAX_USD` stays a public term (/terms prints it). Copy, comments,
  commits, docs and tests never state a threshold, window or signal: suites draw a random table
  (`scripts/lib/credits-guards-table.js`) and read their limits back from it.
- **Credits freezes:** `charge.dispute.created` and `radar.early_fraud_warning.created` freeze the key
  (a running call's hold is released, not debited). Credits and seller ads read one rule
  (`src/card-case.js` `cardCasePath`; never copy it): a fraud warning, or a dispute closed as `prevented`,
  sends and takes nothing by itself and is listed for a person, unless its `case_type` is `block`. After a
  fraud warning the unspent balance is owed for approval (`refundRequestsOwed`,
  `POST /__operator/credits/fraud-refund`); only a `block` case is refunded on the warned payment
  automatically (`CREDITS_EFW_AUTO_REFUND`, on unless off) inside the private table's day total. Only a refund actually sent (refunded or pending) closes
  the review and counts against the day; any other answer gives the day back (an approval answered
  `disputed` holds the review in that state). A warning on a payment already disputed keeps `disputed`
  as the key's cause and holds the review (`disputed` state) until the dispute closes; a dispute on a
  warned payment keeps `fraud-warning` as the cause. An owed review is listed (`refundRequestsOwed`)
  except while a dispute is open. Closing a dispute records it whatever the key's cause: won, the key
  stays frozen for a warning and the review is owed again; with no warning, a won dispute lifts the
  freeze. Lost (`disputeClosed`, status `lost`): the disputed amount leaves the balance once (the
  payment's `lostCents`, never refunded again), a key the dispute alone froze is enabled again while
  another payment on it is left (a fraud warning keeps it frozen, its review owed for what is left),
  and one whose every payment is gone stays disabled with nothing owed. Disputes are kept per payment
  (`rec.disputes`, one per payment intent): the key stays frozen while any dispute on it is open, each
  close settles its own payment only, and the review is owed only once none is open. Statuses `won` and
  `warning_closed` lift, and `prevented` with `case_type` `block`; `lost` takes; any other closed status
  (`prevented` of another kind, or naming none, among them) keeps the key frozen
  and lists the dispute in `disputesToReview` (`/__operator/credits.json`; `creditsRefunds` reads owed,
  refunds wait) until `POST /__operator/credits/dispute-reviewed` records won or lost; only then does
  the key thaw (the won or lost rule above). A close that arrives before its create is applied then and
  the create (same dispute id) freezes nothing more: a won or lost one leaves the key usable, any other
  status freezes it at the close until a person resolves it. A warning on a payment with no
  key yet is remembered in the store (`_warned`); a later claim or top-up on it is refused
  (`refused-review`) and refunded in full. `fraudReviews` is on `/__operator/credits.json`. Stripe
  event ids are deduplicated in the shared store as well, and forgotten again when handling throws,
  so the redelivery is applied.
- **Starter balance** (`src/credits-starter.js`, `CREDITS_STARTER_BALANCE`): a key record of its own with
  `starter: { micro, at }`, no payments and `loadedMicro` 0, written only by `credits.issueStarter` after
  `createStarterGrants().claim` decided the grant in one compare-and-swap of the `credits-starter` document
  (keyed digests only). Every money reader treats it as promotional: `bookDebit` skips `onDebit` (no sale,
  no tax, no revenue), the stats method is `starter` (`viaStarterCredit`, never the paid series), the funnel
  and traffic classes never read it paid, `paidShareOf`/`cashValueMicroOf` are 0, a refund answers
  `promotional`, wind-down, dormancy, top-up and campaign funding skip or refuse it, and the operator status
  counts it apart from `outstandingUsd`. A new money reader of credits records checks `isStarterRec`.
- **Combined balances** (`src/credits-combine.js`, `credits.combineBalances(keepId, moveId, email, { plan })`,
  `POST /credits/account/combine`): the payments, balance, figures, disputes and app-day totals of one bought
  balance move to another of the same email. One transaction over both rows, locked by hash order; on the file
  store a mark, the closed record carrying the kept one (that write is the combine), then the kept record, ended
  by the next lock of it (`finishCombine`). It books nothing. Each payment keeps `usedMicro` (spent before), and
  every walk that shares a balance over payments caps by it (`unspentCapCents`); `paidMix` holds the paid share.
  The moved record stays `disabledReason: "combined"` with `combinedInto`: a reader of a record by key id that
  acts on money or apps goes through `liveKeyById`, never `keyHashById`. A write by key id uses `mutateLive`, one by
  payment `onPaying`: a combine or a new key can move the record between the lookup and the lock, so both look
  again, and throw with `retryEvent` when it will not hold still (the webhook is sent again, never dropped). Refused, with nothing moved: a hold, a
  reservation, a refund, an open dispute or review, a running campaign, a starter balance, another use or tax
  place, a sum over the cap. A dispute lost or a dashboard refund on any payment then draws on the whole
  balance, as on a topped-up one. The old key's refusal (`combined`) is replayable.
- **Stripe webhook events to subscribe** (the endpoint's event list in the Stripe dashboard; an event
  not subscribed never arrives): `checkout.session.completed`, `checkout.session.async_payment_succeeded` (a delayed payment
  method's success: the same issue-once claim), `checkout.session.async_payment_failed`, `payment_intent.payment_failed`,
  `charge.failed` and `checkout.session.expired` (a seller ad's payment that did not go through: `charge.failed` alone says
  that the processor's own check blocked it, `checkout.session.expired` that the card page ran out; without them a failed
  ad payment still counts from `payment_intent.payment_failed`, as declined),
  `radar.early_fraud_warning.created`, `charge.dispute.created`, `charge.dispute.funds_withdrawn` (a
  backstop: freezes the key when no dispute on its payment is recorded yet; the ledger is marked only by
  the create and the close), `charge.dispute.closed`,
  `charge.refunded`, `refund.updated` and the subscription and invoice events the monitors read.
  A delivery verifies under `STRIPE_WEBHOOK_SECRET` or `STRIPE_WEBHOOK_SECRET_NEXT` (unset by default;
  set it to the new endpoint's secret while two endpoints deliver, then move it to the first).
  `MONITOR_TERMS_NOTICE_DATE` (YYYY-MM-DD, unset by default; `src/monitor-scheduler.js`) mails each
  monitor subscription that began before that day one notice naming the day and how to cancel, once per
  day value; unset, not a calendar day, or a day after today: nothing is sent.
- **Before listing OUSD** (`ousd` in `TEMPO_CURRENCY`): make one real OUSD payment through Tempo's relay
  (testnet 42431, then mainnet) and fund the Tempo refund wallet with OUSD; the suites stub the relay. The
  Visa CLI sentence on /what-is-mpp and /how-to-pay stays gated on OUSD being listed (`visaCliMppSentence`).
- **Rollback notes:** before rolling back past this batch, rewrite `TEMPO_CURRENCY` names as
  addresses (an earlier build reads only addresses: write the OUSD address, or remove `ousd`), and read
  `fraudReviews` on `/__operator/credits.json` (an earlier build has no fraud-review state: settle owed
  reviews by hand first). Unset `MCP_OAUTH` and `CREDITS_GUARDS_JSON` before a build without them.
  Before rolling back below batch 12 with CREDITS_SALES on, run the account sweep (it deletes expired
  sign-in `codes` and `_reveals`; an earlier build never sweeps the reveals).
  Before rolling back past 2.29.14, settle every row of `refusalsAwaitingApproval` and `refundApprovalsOwed`
  (`/__operator/credits.json`) and wait until `reversalsNotMatched` (`/__operator/monitors.json`) is empty (nothing
  settles one of its rows by hand; each finishes once Stripe answers): an earlier build does not
  know the outcome `approval` a refused USDC purchase is stored with (`refused-...:approval`, `src/credits.js`) and
  lists no refund owed for it, has neither approval list, and never reads the kept refunds and disputes again.
- **Wind-down (/terms "If the service stops"):** `src/wind-down.js` is one switch (`SERVICE_WIND_DOWN`
  on/off, else the stored state set by `POST /__operator/wind-down {"on"}`, read again every 30 s). On:
  `creditsSalesEnabled()` and `monitorSalesEnabled()` read false, so every offering surface stops (no new
  pack, top-up, card or MPP monitor subscription, no MPP period pulled), while `creditsHoldersServed()`
  keeps the balance page, the spend view, the refund request and connected apps for keys already sold.
  The refund run (`src/credits-winddown.js`, one bounded pass per `POST /__operator/wind-down/refunds
  {"live": true}`, refused while the switch is off; driven by `scripts/credits-winddown-refund.js` or the
  dispatch-only `credits-winddown.yml`, dry by default) refunds each unspent balance through
  `requestRefundOf(..., { cause: "winddown" })` (newest payment first, never more than paid, idempotency
  key per part, the charge read before a resend; the key reads `refunded-winddown`), refunds the unused
  part of a card monitor period and cancels it, and books an MPP period's unused part owed in the refund
  ledger (`winddown-period`) for `refund.yml`. Skipped: a balance disabled for a refund, a dispute or a
  fraud review; a key with a call in flight, or with a wallet top-up still settling, waits (`credits.settling` in the
  plan counts those top-ups, and the run is not over while one is left). A share a wallet paid for is no Stripe payment:
  the list and the settle action never read one there. A refused card is `needs-other-method`
  (`/__operator/wind-down.json?list=needs-other-method`), never re-sent; `POST /__operator/wind-down/settle`
  records it `paid-other` or `return-to-balance` (the disabled key's balance again, so the unclaimed-property
  path takes it; refused 409 `part_pending` while any share of the request is still to be sent). Only a refusal by Stripe (`refusedByStripe`, `src/stripe-refused.js`: a 400, 402 or 404) or a refund that
  failed sets it. After any other error the outcome is not known: a card monitor keeps its subscription and an `error` row in
  the book (invoice, and per payment the amount, key, first and last try), a credits part stays pending with `send` and is
  on the owed list at once, and a later pass reads the
  payment and repeats the same request under the same key; 23 hours after the first try, only an hour or more after the last
  one (`tooSoonToRepeat`). The list says what refunds Stripe has on each card payment (`stripe`, `payments`, `next`), read at
  the request and changing nothing. A settle reads them too: one of ours closes the part (`already_refunded`), and unread
  answers 503. A live pass writes a listed row done when Stripe holds our refund for it, and sends nothing for that row. The script and workflow print counts only (`PUBLIC_LOG` withholds totals).
  What a card monitor's invoice was paid with is read by `readInvoicePayments` (`src/stripe-invoice-payments.js`): an invoice
  returns its payments only when asked (`expand`, or `/v1/invoice_payments` page by page) and can have several, so they must add
  up to `amount_paid` or the answer is "not known yet". Never read `invoice.payment_intent`, `invoice.charge` or a charge's
  `invoice` (gone since 2025-03-31), and never read a missing payment as nothing paid. A monitor's row is done only with a
  succeeded refund or a `proof` that nothing was owed; `waiting` beside the list names each one tried and not settled. A dispute
  or refund event names only its payment: the webhook looks its invoice up (`invoicesOfPayment`) when the records do not know it. While that read fails the
  event is kept (`reversalsNotMatched` in the operator's monitors read) and read again every 15 minutes, never taken as "no monitor". What a `charge.refunded` event says was refunded is never applied: every delivery and every reading of a kept one reads the charge and the refunds standing on its payment, and while that read fails nothing is applied, the event is kept and the answer is 503. The refunds settle a requested credits refund (`settleByRefunds`), never the total alone; one made by hand that later fails makes the part owed again (`handIds`), and a part some of which went back by hand is left owed for a person (`part_returned_by_hand`). A row kept for a day is mailed to the operator once (`src/unread-reversal-notice.js`; no payment or customer in it) and stays kept: nothing settles it by hand, it finishes once Stripe answers. Rows are read again the least tried first. A sale's refunded total follows the charge as read and may go down (`chargedUsd`, `onChargeTotal`: a failed refund reads its charge again); without that reading, or on an invoice's row one payment did not pay whole, it only grows. A monitor's refund that fails after it
  succeeded (`refundUpdated`, or a pass reading it again for 60 days) is owed again and listed. A disputed monitor is skipped, a try made before the dispute is read first,
  and it is open again if the dispute is decided for us. A wallet monitor with no stored price is listed as `unknown_price` for a person, never done.
  Stores without a state database: the stored switch in `WIND_DOWN_FILE` and the run's book in
  `WIND_DOWN_BOOK_FILE` (defaults `/data/wind-down.json` and `/data/wind-down-book.json` when a /data
  volume exists, else none: the operator switch then answers 503 and `SERVICE_WIND_DOWN` is the switch).
- **Credits keys:** new keys are `a402_ck_` plus 32 random bytes; `KEY_RE` also matches earlier keys.
  A URL carrying a key is refused before any middleware reads it (`src/credits-key-url.js`);
  `redactSecrets` removes a key from log text. `POST /api/credits/revoke` disables any key presented,
  one answer for every key. Past the private table's failed-key bound (`badKey`, `src/credits-guards.js`)
  a client's further failed lookups are answered 429 for its window (one fixed shared counter per
  client, written no more once held; without the table nobody is held); a valid key is always served. Holders set per-key daily and per-call limits on the balance page
  (`setLimits`), and beside them a "May not buy" rule: the catalog's own tool categories the key may not buy
  (`rec.limits.blocked`, offered by `src/credits-categories.js`; none set, any tool). The gate reads the
  route's category before any hold and answers a blocked one 402 `category_blocked`, uncharged, on a key,
  a connector grant and a run from the balance page alike. "Ask me above" (`src/credits-approvals.js`,
  `limits.askAboveMicro`): a call every other rule passes and priced above the amount is answered 402
  `approval_required` with no hold; the request is one entry on the key's record (`rec.approvals`: a digest of
  the route, query and body, the slug, the price, a short masked summary), the holder gets one email and
  answers by a signed-in POST (`/credits/account/approvals`); the same call sent again uses the yes in the
  write that places the hold. Bounds, lifetimes and what ends a request are in that file's header. A key used again after `CREDITS_KEY_IDLE_DAYS` (30) without a use is counted for the
  operator (`idleKeyReturns` on `/__operator/credits.json`, `src/credits-key-watch.js`): counts only, no
  call refused or changed. `CREDITS_KEY_NETWORK_WATCH=on` (off by default, and turned on only with the
  privacy page's sentence for it) also keeps, per key, at most four keyed digests of the networks it was
  used from (an IPv4 /24, an IPv6 /48; never an address, a key or a key id; 400 days) and counts a return
  from a network not on file (`idleKeyNewNetwork`; `scripts/test-credits-key-watch.js`).
- **Proof-of-work single use (`src/pow.js`):** with the state database the gate redeems through
  `claimSolution`: the challenge is inserted in the shared table before the call is served and the
  row count decides, so two containers serve one solution once. The wait is bounded (`POW_PG_CLAIM_MS`,
  400 ms); a table that does not answer serves a pure-CPU tool on the local check and refuses a free
  tool whose run costs something upstream (`POW_FAIL_CLOSED_SLUGS`, from `src/upstream-cost-class.js`;
  empty while the free tier is pure-CPU), which then meets the usual payment offer. Counts on
  `/__operator/serving-health.json` (`powReplay`; `scripts/test-pow-pg.js`).
- **Card store directories:** with no state database, `CREDITS_DIR` (default `<data root>/credits`,
  `src/credits.js`) and `HUMAN_CHECKOUT_DIR` (default `<data root>/human-checkout`, `src/human-checkout.js`)
  hold the card stores' files; the data root is `/data`,
  else `/tmp`. With a state database the report store's directory still holds `_pending-finals.ndjson`
  (final records waiting to reach the database). Test-only in practice: `ownStoreEnv` (`scripts/lib/own-stores.js`) gives each test server its own.
- **Settle-failure breakers:** `src/gateway-settle-breaker.js` (per wallet on `/v1` and other
  wallet-only tools). The key is the signed EVM payer (per network), the verified Tempo sender,
  the credits key, or the signer read from a Solana, Algorand or Stellar payment
  (`src/non-evm-payer.js`, `svm:`/`avm:`/`stellar:`, never case-folded); the client IP only when
  none can be read. Each failed settle is read for the fault it proves (`settleFailureFault` in
  `src/settle-fault.js`, from the receipt code and the facilitator's raw words the receipt guard
  keeps on the request; the Tempo gate's `SETTLE_FAULT` mark): a verdict on the buyer's payment
  (balance, signature, an authorization used or expired, or the chain's own balance words: an EVM
  token's "exceeds balance", Solana's transfer `Custom:1` or `InvalidAccountData`, Stellar `#10` or
  `op_underfunded`, an Algorand asset underflow) counts at `GATEWAY_SETTLE_BREAKER_MAX`; a failure
  of unknown cause (a revert or simulation naming no balance, a bare `settlement_failed`, a 402
  with no receipt, a pending settle) counts at `GATEWAY_SETTLE_BREAKER_UNKNOWN_MAX` (default 3x)
  and its 429 says only that settlement did not complete; ours or a third party's (timeouts,
  store or hook failures, our relayer or credentials, facilitator HTTP errors, billing refusals)
  never counts. Unknown and not-buyer runs at the normal count also raise the burst alarm
  (`unprovenTrips`). A signed EVM payer is counted per network its payment named (key
  `payer@network`, read through `decodePaymentHeader`), so its 429 holds that network only, says the
  wallet can pay on another at once and carries `retry`, `refusedNetwork`, `retryAfterSeconds` and
  `otherNetworksFrom` (`src/tool-error-fields.js`); a Tempo sender, a credits key and the IP
  fallback keep one key. No request is refused for other buyers' failures: `GATEWAY_SETTLE_BREAKER_GLOBAL_MAX`
  distinct failing `/v1` buyers in a window set `settleFailures` on `/api/gateway-status` to `burst`
  (ok / burst) for one window; so does ONE signed EVM payer whose `/v1` failures read refusing
  (the same rule that refuses it) on `GATEWAY_SETTLE_BREAKER_MULTI_NETWORK_MIN` networks (default
  3, never under 2) inside the window, since the per-network count would otherwise let one wallet
  be served unpaid up to the limit on every offered network with no word moving (shared window
  `gwb-nets` per payer; an alarm only, the wallet's per-network refusals are unchanged); and `COMPOSITE_GUARD_GLOBAL_MAX_FAILS` unsettled report or media
  runs set `unsettledReports` to `burst` for `COMPOSITE_GUARD_GLOBAL_PAUSE_MS`; each logs a line
  and the heartbeat and the status Worker page on `burst` under one issue per word that `ok`
  closes. The shared flags are `gwb-alarm` and `cg-alarm`, read by the status words only; the
  earlier `gwb-pause` and `cg-pause` are neither written nor read, and payer-only windows are not
  read for a payment that names a network, so a deploy overlap refuses nobody. **Service-wide bound:**
  `GATEWAY_SETTLE_BREAKER_GLOBAL_MAX` distinct buyers whose `/v1` failures are a verdict on their
  payment (`buyer` only; never unknown, not-buyer, withdrawn or pending) raise the flag `gwb-wide`
  for one window; while it is up a `/v1` consult reads a key's verdict count (never its unknown
  count, which keeps `_UNKNOWN_MAX`) at
  `GATEWAY_SETTLE_BREAKER_BURST_MAX` (default 1) only for a wallet that has never settled (no
  settled call in the window and no paid sale on the books, `payerHasPaidSale`, read only while the
  flag is up and the lower count would refuse; a read that throws counts as paid), under the same
  share rule, its refusal held no longer than the flag. A rotated wallet is served one unpaid run
  instead of three; a wallet that has ever paid, a fresh wallet, a wallet whose failures are of
  unknown cause (below `_UNKNOWN_MAX`) and the catalog consult are served as before. The 429 says
  the service-wide bound is why.
  **One authorization:** a served run whose settle fails for the buyer's fault (the same `buyer`
  class the wallet count reads; never ours, an unknown cause, a withdrawn sub-cent refusal or a
  payment still settling) is also counted per signed EVM authorization (`payer@network#nonce`, shared `gwb-auth`);
  at `GATEWAY_SETTLE_BREAKER_AUTH_MAX` (default `MAX`) that authorization alone is refused with
  `hint: sign-new-authorization`, and a new authorization from the wallet is served at once. A wallet is refused only when it holds
  `GATEWAY_SETTLE_BREAKER_MAX` failures in the window AND they are more than
  `GATEWAY_SETTLE_BREAKER_MIN_FAIL_SHARE` (default 0.5) of its outcomes there; settled calls
  stay in the window as outcomes and never erase failures, so a buyer settling hundreds of
  calls is not cut off by a few replayed authorizations, whatever order the fast reverts and
  slower settlements land in; `GATEWAY_SETTLE_BREAKER_HARD_MAX` (default 40) failures refuse
  a wallet whatever it settled, the bound on unpaid handler runs. **Runs in flight:** the counts are
  of recorded outcomes, and calls that arrive together are all consulted before the first fails, so
  for a payer with NO paid record (`src/paid-record.js`: no settlement seen by this process, no paid
  sale on the books) the consult also counts the key's runs in flight
  that are taken from the payer's balance after the handler (an x402 header, a Tempo pull credential)
  and were not admitted as covered or trusted (`coveredRunStateOf`); such a call is refused 429
  (`Retry-After` 5 s; x402 and a Tempo pull credential are not charged for it) once failures plus
  counted runs in flight reach `_HARD_MAX`. Never counted: a covered or trusted run, any payer with a
  paid record, a card, credits, a Tempo push credential, a key that names no wallet, and everything
  with `INFLIGHT_COVER` set to `off` or `composite` (the consult is then as it was). Per process. **Past its
  count:** `GATEWAY_SETTLE_BREAKER_OVERRUN_ALARM` (default `MAX`) verdict failures recorded for one
  key after its count already read refusing (runs served past the bound) set `settleFailures` to
  `burst`, from the `/v1` and the catalog consult alike; an alarm only. The address fallback key is
  the IPv6 /64 (`limiterKey`), as is the composite guard's; a card buyer refused at its count is not
  told about a wallet or a balance.
  Unpaid batches that reach
  `GATEWAY_SETTLE_FIRST_BUDGET_USD` over the last 24 hours set a word of their own, `unpaidBatches`, to `burst`. The `/v1` burst alarm otherwise counts distinct buyers, not
  failures. Only a refusal whose offer the next 402 withdraws (`isWithdrawnSubcentRefusal`)
  stays off the buyer's count, and it still feeds the `/v1` burst alarm, each one counted on
  its own; every other facilitator billing refusal (`src/payment-reject.js`) counts in both
  breakers and the composite guard, with a 429 that names it instead of the wallet.
  The composite guard (`src/composite-spend-guard.js`) reads its window the same way: a settled
  run stays as an outcome and never erases failures; a payer is blocked at
  `COMPOSITE_GUARD_MAX_FAILS` only while failures are more than `COMPOSITE_GUARD_MIN_FAIL_SHARE`
  (default 0.5) of its outcomes, and at `COMPOSITE_GUARD_HARD_MAX` (default 10) whatever it settled.
  A report run settled first (paid; a failure after it is owed) or refused at its settle point
  (nothing paid ran) is neither counted nor cleared there.
- **Settle first (the one exception to handler-first):** `src/settle-first.js`;
  `GATEWAY_SETTLE_FIRST=off` settles every run after its handler, `always` forces the budget mode
  on, anything else is automatic. Normal operation is unchanged. On the routes in
  `SETTLE_FIRST_SLUGS` (server.js: every `/v1` chat, Messages, Responses and generateContent tier
  and the metered tier, embeddings, rerank, speech, `/v1/images/generations` and the fast, pro and
  edit image tiers, and dub; not video; plus `SETTLE_FIRST_CATALOG_SLUGS`: web search and answer,
  image generation, speech, transcription and judgment, each settling after its own
  input checks and before its first paid upstream call; and `SETTLE_FIRST_REPORT_TOOLS`, the report
  products (`EXPENSIVE_COMPOSITE_SLUGS` less `OWN_GLOBAL_BOUND_SLUGS`), settling at their first
  `fetchOpenRouter` call after their own checks and free source reads; the unsettled runs of both
  lists count toward the wallet's settle-first count and the budget meter like a `/v1` run's; and the
  batch tool, settling once its first inputs have answered (at least one for a short batch, three for a long one) and the rest clearly fits in its time or just before the payment expires (so a later input's failure is charged and owed back), with a budget book of its own, `BATCH_LANE`, and a 30-minute note of buyers whose unpaid batch a limit of ours cut short, where the payment can be charged first, `src/batch-charge-first.js`),
  `settleFirstPlanFor` asks `gatewaySettleFirstPlan` (the settle
  breaker) for a verified x402 payment or a Tempo pull (`settleFirstPaymentKindOf`: never card, credits,
  proof-of-work, a trial, a first-call allowance grant, or the resend of a payment already settled
  first). **Who, always:** `unsettled-runs`, a wallet (per network) holding
  `GATEWAY_SETTLE_FIRST_UNSETTLED_MAX` (default 2) `/v1` runs that did not settle, with no settled
  call since, caused by the buyer (WHO IS COUNTED: buyer, `src/gateway-settle-breaker.js`: insufficient funds, an expired or
  invalid authorization, a hang-up without a ticket), or a settle that ended without showing whether
  the transfer was sent (`settlement_unconfirmed`, the one named exception, `SETTLE_FIRST_COUNTED_CODES`
  in `src/settle-fault.js`, still never counted toward refusing the wallet); other facilitator, network
  or server failures no longer count (nor does an unknown cause);
  `authorization`, one signed authorization holding as many;
  `authorization-reused`, one signed authorization holding as many runs that did not settle for a cause
  that was NOT its buyer's (ours, a facilitator's, the network's): counted under that authorization
  alone, never the wallet, so the wallet's other payments are served after their handlers as before, a
  payment that cannot settle first is not asked for another one, and no route refuses anyone for it.
  **Who, only in the budget mode:** `never-settled` (no settled call in the window and no paid sale
  on the books, `payerHasPaidSale`), `history-unread` (the ledger did not answer), and `unsettled-runs`
  already at ONE such run for a wallet with settled history (so past the budget no wallet takes a second
  unpaid run; under it the count above stands; nothing is reserved at risk for it and nobody is refused).
  **Who, by the payment's own life:** `payment-life`, an Algorand payment admitted on a default-length
  route with less than the 20 s default plus the 6 s settle allowance left (`paymentLifeAsksSettleFirst`,
  `src/rail-validity.js`): taken before the run on a route with a settle point, refused by nobody.
  **The budget mode** (`src/settle-first-meter.js`): on while the rolling 24-hour upstream cost of
  `/v1` runs that ended unsettled, whatever the cause (the breaker's `setUnsettledRunListener`; priced at the cost the
  run noted on its scope, `noteRunUpstreamUsd` from `stripBilling`, else the run's quote; a payment
  refused at its settle point, an option-A answer or a resend ran nothing unpaid) plus the price at
  risk of never-settled wallets' runs served first and still in flight (`admitServedFirst`, decided
  and reserved in one synchronous step) is at or over `GATEWAY_SETTLE_FIRST_BUDGET_USD` (default 5),
  or while the meter cannot be read (a configured Redis that does not answer, or has not answered
  yet: on, since that answer refuses nobody). Shared through Redis (tally `sfm-cost`, one hash per
  clock hour of per-minute micro-dollars, 26 hours of life; window `sfm-risk`), read at most every
  `REFRESH_MS` and only for a never-settled wallet's run; a restart reads it back. Figures are on
  the operator view (`settleFailures.settleFirst.meter`) only; the log says "on" or "off".
  **Option A:** an `upto` or Circle Gateway batched payment the plan names is answered the route's
  own 402 (`exactPaymentRequiredAnswer`: the vendor's unpaid 402 with every plain exact accept
  first, `error: exact_payment_required`), uncharged, counted by nobody (`markExactRequired`); the
  verify hint leaves its body alone. **When:** at the run's settle point, `settleBeforeUpstream`,
  after the handler's own checks. **How:** `settleVerifiedPaymentFirst` (payments.js) calls the
  vendor's `processSettlement` once with the payment an afterVerify hook kept; the vendor's call
  after the handler is answered with that settlement (`installSettleFirst`). The 402, its accepts
  and the Bazaar metadata are untouched outside option A. **After the settlement** a 4xx/5xx is
  booked owed (note class `settle-first-failed`) and its body restated (`src/settle-first-body.js`:
  `charged`, `refundOwed`, `retry: "same-payment"`, `transaction`, `refundStatusUrl`). **The same
  payment sent again** (`src/idempotency.js` credit, keyed on the payment's identity and route,
  the body's digest kept in the record and compared only when a credit is stored, so a large body
  with no credit is never hashed before the paywall; bound to the payer's signature, 24 hours;
  an unspent credit is never replaced by another body's): the server holds the debt void
  (`voidOwedForServe`, note `resend of the same payment: running [attempt <8 hex>]`), marks the
  request (`settledFirstResendOf`: the paywall, the cover admission and the hang-up ticket skip it),
  runs it, and keeps the row void with the served note on a final 200 or reopens it under its class
  otherwise; the held-claim sweep (src/tempo-push-debts.js) reopens a hold whose run never ended.
  **The resend bound** (`SETTLE_FIRST_MAX_RESENDS`, 2): one payment runs again at most twice; the
  credit keeps the count, written before each run under its claim (given back when a limit of ours
  refused it before anything ran: `resendRanNothing`). A resend that is not served is
  counted like a run that did not settle (the wallet's settle-first count and the budget meter;
  never the wallet's refusing count or the alarms); a further resend runs nothing, is charged
  nothing more, and is answered 402 `resend_limit_reached` (`charged: true`, `refundOwed: true`
  until the refund is paid) with the debt's refund status and lookup.
  **A daily usage ceiling at a settle point** is TAKEN, not read (`settleBeforeUpstreamHolding`,
  `hardCapHold`): the unit is held for the run's call (`takeHardCap` uses it), given back when the
  payment does not settle or the run ends unused, so runs settling together never pass a ceiling
  that then refuses a charged call.
  **Refunds:** an owed row of this class is repaid by the human-run `refund.yml` like every other
  owed row; nothing repays it on a schedule. Suites: `scripts/test-settle-first.js`,
  `scripts/test-settle-first-meter-redis.js`.
- **Runs in flight are covered together:** `src/inflight-cover.js` (`admitCoveredRun`), called
  through `admitPaidRun` (server.js) before the breaker consult on EVERY mount of a paid handler that
  is not proof-of-work payable: the kit dispatcher, and `withToolCallLog` for the six bespoke content
  routes (`extract`, `meta`, `dns`, `render`, `screenshot`, `pdf`) and the memory family. A new mount
  of a paid handler calls `admitPaidRun` too. (The referral gate bounds its own lane.) Each payment
  is verified alone and settled after its handler, so a run is admitted only when the payer's
  balance of the paying token covers every run it has in flight plus this one; otherwise 429 before
  the handler ("You have not been charged").
  **The rules.** On the report and media routes (`EXPENSIVE_COMPOSITE_SLUGS`) a run is judged as
  it always was: the admission gives a balance read up to 5 s (`COMPOSITE_SETTLE_WAIT_MS`), a run
  the balance does not cover answers 429 with `Retry-After: 30` in the words it always had, and an
  unread balance admits `INFLIGHT_COVER_UNREAD_MAX` (4) runs in flight for every wallet. On every
  other paid route there is no bound on a wallet's runs at once other than its balance, and no
  call waits for another call's settlement to make room. Two waits remain, each bounded by the
  admission wait (`ADMIT_WAIT_MS`, about 1 s; `COMPOSITE_SETTLE_WAIT_MS`, 5 s, on the report and
  media routes): a call whose balance read is slow waits up to it for the read, and a call refused
  while another call of the wallet is settling answers after up to that same wait.
  *Balance read* inside `ADMIT_WAIT_MS` (about a second): the run is admitted if and only if the
  balance covers every run the wallet has in flight plus this one, however many those are (a funded
  wallet's 200 calls at once are all admitted at once); otherwise 429 (`Retry-After: 30`), no
  settle attempted, so the wallet takes no strike. While another run of the wallet is settling (its
  payment may be off the wallet while the ledger still counts it) and cover cannot be confirmed
  yet, the 429 says "Another call from this wallet is still settling" with `Retry-After: 5`.
  *Balance not read right now* (the read failed, did not answer inside the wait, or the account
  cannot be read by this server): the run is judged on the wallet's LAST GOOD READ, the last
  balance this server read for that wallet and token no longer than `GOOD_READ_MAX_MS` (15 min)
  ago, less what the wallet's runs have taken or hold since. Covered: admitted. Not covered: the
  allowance below applies (a kept read is never stricter than no read: the wallet may have been
  funded since). `taken` grows only by what a run took: a settlement's amount (the amount the
  settle reports under a ceiling, `markCoveredRunSettled(req, amount)`), nothing for a run whose
  answer ended at 400 or above with no settlement, and the full amount for any other end. A read
  BEGUN inside the same judgment and then lost stands (never the allowance): refused 429 with
  `Retry-After: 5`; a read cached from before the judgment is a kept read like any other. One
  ledger key per balance: an EVM payment that names no asset is keyed on the chain's token. A wallet gets a good read from any read made for it and from one background read
  when a payment of its settles and it has none younger than `GOOD_READ_REFRESH_MS` (5 min): that
  read is queued in the lane (skipped only when `BG_QUEUE_MAX`, 32, already wait there) and, after
  a background read on a network fails, none is asked for there for `BG_BACKOFF_MS` (10 s). The
  read lane is PER NETWORK (8 at once each), so reads hanging on one chain take no place from a
  wallet on another; a read an admission waits for takes a place before queued background reads,
  which hold at most half a lane (`BG_IN_FLIGHT_MAX`), and a queued background read an admission
  asks for is moved up. The
  per-wallet store (`wallets`: the sum taken, the good read, the last settlement) is bounded:
  `WALLETS_MAX` (50,000) keys, and a wallet with nothing in flight goes after 15 min untouched. A
  read record is a lower bound wherever it is held (`lowerOf`: its balance less what the wallet's
  runs took since it was asked for), and a judgment that has had a read keeps it: a later read
  that does not answer never makes it an unread one. A read that already reflects a settlement
  (that run's amount then taken off it again) leaves the judgment undecided with nothing in flight:
  its one follow-up read is let finish, bounded by the read timeout (`READ_TIMEOUT_MS`, 2.5 s),
  instead of the admission wait. A slow read marks nothing; a read that FAILS
  marks that account's reads down for 10 s (one log line a minute per network), during which its
  admissions wait 25 ms for a read and one read a second is made for it (`READ_FAIL_GAP_MS`). The
  report and media routes are never judged on a kept read. With nothing in flight a run is
  admitted on verify's proof, unless a run of the wallet settled after the request arrived
  (`req.__a402ArrivedAt`): then it is judged like any other.
  *Judged at once:* off the report and media routes, a wallet whose last good read is no older than
  `KEPT_AT_ONCE_MS` (5 min, the settlement refresh's age) and covers every run it has in flight
  plus this one (`lowerOf`, with another container's runs added) is admitted on it at once, with no
  read waited for (`admittedAtOnceOnKeptRead`); only before the judgment asked for a read of its
  own, and only on a read begun after another container's view when one holds a run. With the
  shared half on, the wallet's settled mark is read first (once per judgment, `readSettledMark`):
  a settlement another container made drops the kept read, and the run is judged on a new one. A run that
  read does not cover, or an older read, is judged as before (the one-price mirror still refuses).
  *The read gap:* a wallet's reads are at least `INFLIGHT_COVER_READ_GAP_MS` apart (default and
  most 10 s, the read cache's length, past which a gap changes nothing; least 1 s); inside it a
  judgment its record does not cover is decided on that record as it is (`short`, no read), so a
  wallet funded within the gap is recognized when it ends. A `short` or `beside` refusal on a
  record from before the judgment says so: `Retry-After` is the time left in the gap (at least 1 s,
  at most the gap; `refusedInReadGap`), and one on a read made for the call keeps 30 s, past the gap;
  either says "add funds to this wallet, then retry after Retry-After". Not held back by the gap: a read needed because another container holds
  a run, the follow-up read after a settlement counted twice, a wallet with no record.
  *The daily budget:* a read whose RPC list reaches a capped host (`ceilingOfRead`: EVM, Solana and
  Tempo lists; `AGENT402_BASE_RPC` for Base) takes a unit of the `cover-reads` share in
  `src/upstream-hard-caps.js` (`HARD_CAP_SHARES`, shared across replicas like the ceilings):
  `INFLIGHT_COVER_READS_DAILY_MAX`, default a fifth of `HARDCAP_ALCHEMY_CALLS`, a set value held to
  half of it (the ceiling off: the set value, or none). A read dropped unmade gives its unit back
  when it took one (a read made past the budget took none).
  Past it a wallet still gets one read a minute (`BUDGET_SPENT_WALLET_GAP_MS`, `readsPastBudget`), so
  a funded wallet held to the allowance recovers within a minute instead of at midnight; any other
  read is not made (`readsOverBudget`) and the call is judged exactly as when reads are down (the
  kept read, or the allowance; nothing waits). Any payer's calls spend the budget, a call that ends
  4xx included; past it the per-wallet minute bounds each wallet, not the number of wallets.
  Counts on the operator view (`inflightCover.readBudget`, `readGapMs`). The longest admission off
  the report and media routes is `ADMIT_SETTLED_READ_MAX_MS` (the wait plus the read timeout,
  3.5 s), when a settlement lands during the read.
  *No good read that recent, balance not read:* a fixed allowance of runs in flight, never an open
  door: `INFLIGHT_COVER_UNREAD_MAX` (4) for a payer with no paid record (`src/paid-record.js`) when
  the admission began, `INFLIGHT_COVER_UNREAD_PAID_MAX` (16) for one with a record; a run past it
  answers 429 at once (`Retry-After: 5`). This is the one place a wallet whose balance would cover
  its runs can be refused.
  A balance can be moved out while covered runs are in flight: those runs fail at settlement, and
  the settle breaker answers afterward (`src/gateway-settle-breaker.js`).
  **The refusal's class** rides on the error (`coverRefusal`: short, settling, beside, unread,
  kept). `src/refusal-reason.js` files it as `cover_*` (third argument, the error), and the tool
  log prints one line per wallet per minute and a summary line for the rest, the wallet by its
  first characters (`createCoverRefusalLogSampler` in `src/prepayment-refusal.js`,
  `noteCoverRefusalLog` in server.js, called once per refusal on both mounts of a paid handler,
  the page-content and memory routes included). The refused call's `[paid-timing]` line follows
  the same answer (`markCoverRefusalLine` in `src/paid-phase-timing.js`); a call that ran prints
  as before. A `short` or `settling` refusal is the payer starting more than its balance covers
  and is not counted by the top-buyer failure alarm (`BUYER_COVER_REFUSALS` in
  `src/top-buyer-failures.js`); `beside`, `unread` and `kept` are. `coverageReads` on
  `/api/gateway-status` (`coverageReadsVerdict`) publishes two words. `status` reads `degraded`
  for ten minutes after an admission decided without a balance read made for it, `off` with the
  check off, else `ok`; one wallet can make it read `degraded`. `alert` reads `sustained` only
  when such admissions fell in 3 or more separate minutes of the last 10 AND for 3 or more
  accounts (an account with no balance source is skipped), else `ok`. The status Worker and the
  heartbeat page on `alert: sustained` only, under one title, and close on the second read in a row
  with `alert` ok (whatever `status` reads: one wallet keeps it degraded) or `status` off (or ok).
  **Across containers:** the wallet's last-settlement mark is shared (`inflight-cover-settled`, a
  flag per wallet that lapses after `SETTLED_MARK_MS`, 2 min): before verify's proof is trusted
  the mark is read once, and a settlement another container made forgets the last good read. A
  reservation in the shared window counts only while the process that
  wrote it keeps its liveness key (`inflight-cover-live`, `INFLIGHT_COVER_LIVE_TTL_MS`, default
  30 s, renewed on a timer), so a container killed mid-run stops being counted within that time.
  That rule applies only to a reservation whose id carries this build's mark (`LIVE_MARK`): a build
  that keeps no liveness key writes ids without it, and its reservations count until they age out
  of the window, so the older build's runs are never dropped while a deploy overlaps. A dropped
  reservation is a departure (the wallet's next judgment is made on a read taken after it, and its
  good read is forgotten), and a process whose key renewal comes later than the key lasts writes
  the reservations it still holds back (`beatOnce`).
  Terms (`coverTermsOfRequest`): the x402 EVM authorization or Permit2 (the MPP evm wire arrives as
  one), a Circle Gateway batched payment (judged on the signer's Gateway balance, `/v1/balances`), a
  Tempo pull credential from a verified sender (`req.mppTempoPull`), and Solana (a transfer
  debits ONE token account: the transfer's SOURCE token account, keyed and judged on that account
  alone, `getTokenAccountBalance`, whoever owns it, so a wallet paying from several accounts is
  judged per account; the paid record is the authority's, `owner`; when an account of the transfer
  is a lookup-table entry the source is not known, so the WALLET, its static authority, `byOwner`,
  read as the LARGEST single token account of the accepted mint it owns by
  `getTokenAccountsByOwner`, never their sum, none reading unknown (every such read goes through
  `src/solana-token-accounts.js`; where a lane no longer serves the scan it reads the associated
  account alone, which cover reads as unknown); a wallet's runs in the two
  shapes are counted together in one process, `ownerStatic` in `src/inflight-cover.js`, since one
  account may back both), Algorand and Stellar payments
  (`src/rail-cover.js`, amount and asset from the matched `accepted`). Balance reads, one bounded
  read each, null = unknown: EVM `balanceOf` (chains from the rails table), Tempo `balanceOf` on
  `TEMPO_RPC_URL`, Solana `getTokenAccountBalance`, algod's asset holding, Horizon's classic balance
  of the asset whose contract id is the accept's. Never judged here: credits, a card, a Tempo push
  credential. **An unproven Tempo sender** (a pull the gate could not prove: a multisig envelope,
  whose config cannot be checked here, an own-key sender whose account code could not be read, or
  any other shape; `mppTempoPull.ledger`) is booked on the
  client address it came from (`unproven` on the terms, `clientAddressKey` in `src/rail-cover.js`),
  one ledger for everything that address sends this way whatever account, config or key each
  credential names: no balance is read, it has no paid record, and `INFLIGHT_COVER_UNREAD_MAX`
  runs are in flight at once (429 `unread`, `Retry-After: 5`, past it). The account it names is
  never booked, read or credited, so one balance backs one ledger; when such a pull settles, the
  named account's records are told as of a settlement another container made (the last good read
  is forgotten). A new sender shape the gate cannot prove gets the same mark, never a ledger keyed
  on anything the credential carries. **A multisig account proven by settlement** is the exception:
  when a pull whose owner approvals verify against the config it carries (`booking.commitment`)
  settles, the gate records the pair (account, config commitment) from its settled path
  (`noteTempoMultisigSettled` in `src/rail-cover.js`; nothing in a request writes it), and a later
  pull naming that account under the same commitment, with approvals that verify, gets a verified
  sender's terms: the account's ledger, balance and paid record, no fixed number at once
  (per-buyer bounds stay on the client IP). The pair is a flag in the shared-limits store
  (`tempo-multisig-proof`, read by every container and after a restart; with no shared store it is
  the process's own), lasts `MULTISIG_PROOF_MS` (30 days) past the last settled pull, is written
  through at most once a day, and is withdrawn when a pull under it is not settled for a cause
  that is not ours (`tempoRefusalFault` other than `not-buyer`); a store that does not answer
  leaves the pairs this process has read. A run leaves on its settle success (x402 afterSettle, the fallback chain, the Tempo
  gate), which is also the payer's paid record, or when its response ends.
  `INFLIGHT_COVER=composite`: the check covers the report and media routes only, and the settle
  breaker counts no runs in flight; `INFLIGHT_COVER=off`: the check is off everywhere. Not behind
  the switch (always on): the answer-header stripping on a refused payment
  (`src/answer-headers.js`), the challenge-life rule for card and Tempo pull challenges
  (`src/challenge-life.js`), the settle breaker's IPv6 /64 address key, and the breaker consult
  `admitPaidRun` makes on the bespoke content routes and the memory family. A reservation nobody
  removed (a container that died mid-run) ages out of the shared window after
  `INFLIGHT_COVER_SHARED_WINDOW_MS` (default 900000, minimum 60000).
  Counts on the operator
  view of `/api/gateway-status` (`inflightCover`). Suites: `scripts/test-inflight-burst.js` (every
  wire and mount, `scripts/lib/paid-wires-rig.js`), `scripts/test-inflight-admission.js` (the rules,
  offline).
- **A challenge outlives its run:** `src/challenge-life.js`. The card gate and the Tempo gate (pull
  credentials) settle through a library call that asserts the challenge's expiry again after the
  handler, so before the handler the challenge must have left the route's run seconds
  (`EVM_RUN_SECONDS`; a card route with none, `STRIPE_DEFAULT_RUN_SECONDS` 20; a Tempo route with
  none, 0) plus `CAPTURE_ALLOWANCE_SECONDS` (10): short of it, a 402 with a fresh challenge, nothing
  run or charged. The moment the capture must begin is presented as the run window
  (`presentRunWindow`), so the chat tiers end their upstream work by it. The MPP evm wire settles by
  the authorization's own `validBefore` and needs no such rule (`scripts/test-challenge-life.js`). A Tempo pull
  transaction's own `validBefore` (mppx signs 25 s ahead) is held to the same rule with the broadcast's allowance
  (`TEMPO_BROADCAST_ALLOWANCE_SECONDS` 5, sponsored 16: the sponsor co-signs only with 15 s left) and presented as
  the run's window too; a transaction that does not decode is judged on the challenge alone
  (`scripts/test-connector-run-limits.js`). A route with no run seconds cannot refuse a short life in advance
  (the stock client's 25 s would be refused), and the settle breaker never sees a run its payment's life cut
  (nothing was sent to settle), so `src/tempo-cut-runs.js` counts them per paying
  account (a proven multisig pair; an unproven multisig by client address), by price, in 15 minutes: once they
  come to `CUT_RUNS_MAX` (3) runs of the price asked for beyond what that account's runs settled after the work
  paid, its Tempo pulls settle FIRST (`settleFirstPlanFor`, the routes with a settle point): the gate broadcasts
  at the settle point and never again, the run is bound by no payment's life, and a run that then fails is booked
  owed (`settle-first-failed`) and runs free when the same credential is sent again (the settle-first credit in
  `src/idempotency.js`, keyed on the whole credential; the gate passes it on, `heldCredit`). The first 5xx after
  such a payment clears the account's cut runs for the window, a later one clears one run's price, and no
  account's failures change another's. A payment taken before its run is
  on the late-watch record until the run ends (`recordTaken`), so a killed process's is booked by the sweep. A never-settled Tempo wallet
  settles first on a route with a settle point whatever the budget mode (`settleFirstPlanFor`: a pull is broadcast
  after the work and Tempo holds no funds for it), and a cut run's cost is on that meter. A post-handler broadcast
  the chain refuses as `insufficient-funds` or `simulation-failed` counts as a cut run. A route that pays upstream
  and has no run-seconds entry is budgeted `TEMPO_DEFAULT_RUN_SECONDS` (6, the whole need kept under 20 s) in the
  validity check. On a route that pays upstream and has no settle point of its own (`costsPerCall`, outside
  `SETTLE_FIRST_SLUGS`), an account whose cut runs are due has its Tempo pull taken at dispatch, before the
  handler (`tempoSettleAtDispatch` in `src/server.js`): served once, paid once, a failure after it booked owed
  like any armed run. Nobody is refused or made to wait for cut runs (`scripts/test-tempo-unpaid-runs.js`). An x402 wallet's runs still going on payments that may end before the run
  are one count for every process (`src/short-life-runs.js`, a shared-limits window; a store that does not
  answer leaves the process's own; `scripts/test-short-life-runs-redis.js`). A wallet that never paid settles first once
  those runs come to `CUT_RUNS_MAX` of the price asked for; one that has paid, once they pass that by `PAID_HEADROOM_X` (10)
  times what it has paid here (`paidHeadroomMicro`, `src/paid-record.js`: the ledger's sum or what this process saw settle,
  the larger; a sum that cannot be read limits nothing). Nobody is refused by it. `GATEWAY_SETTLE_FIRST=off` turns this off too. A
  pull that reaches the broadcast and fails (funds moved, nonce spent, expired) is the breaker's, as a buyer
  verdict (`scripts/test-challenge-life.js`).
- **Answer headers:** a header a handler sets for its answer goes through `setAnswerHeader`
  (`src/answer-headers.js`); the guard, mounted before every payment gate, removes the recorded names
  from any response whose final status is 400 or above, so a gate that refuses after the handler
  sends none of the answer (`scripts/test-answer-headers.js`).
- **Signed receipts (off unless `RECEIPT_SIGNING_KEY`):** `src/receipt-signing.js`. The one accepted
  key format: `RECEIPT_SIGNING_KEY` is a PKCS8 Ed25519 private key in PEM, the whole PEM base64-encoded
  as one line, with `RECEIPT_SIGNING_KEY_ID` (1-32 of `A-Z a-z 0-9 . _ -`); optional
  `RECEIPT_SIGNING_KEY_VALID_FROM` (ISO) and `RECEIPT_RETIRED_KEYS` (JSON `[{kid,x,validFrom,validUntil}]`,
  `x` the raw public key in base64url) for rotation. Anything else is refused at boot with the reason
  (`[receipts] signing refused: ...`, never the value) and signing stays off. The signer wraps
  `res.writeHead`/`res.write`/`res.end` and is mounted before every payment gate (beside the answer-headers
  guard), so each gate replays its buffered answer through it after it settled; it signs a final 200 with
  settlement evidence (`receiptFieldsOf` in server.js: a decoded PAYMENT-RESPONSE with `success: true`, the
  Tempo or card gate's settled mark, or `req.creditsDebitId`, the credits debit the gate landed before the
  answer ended: `settleBeforeEnd` in `src/credits.js`, on while the signer is mounted, waiting at most
  `CREDITS_DEBIT_WAIT_MS`, default 3000, then retried as before with no receipt). A one-piece answer gets
  the header; an answer written in parts gets the digest of every byte written, then a final
  `: agent402-receipt <jws>` SSE comment line when it is `text/event-stream` (a comment, never an event: a
  client that JSON-parses every event's data never meets it) and an `Agent402-Receipt` trailer when
  the request sent `TE: trailers` on HTTP/1.1 (declared only on a 200 with no length; a declaration Node
  refuses is dropped, never the answer). Every streamed paid answer (with the signer's
  `onStreamed` hook: `keepStreamedReceiptOnFinalOk`) is signed, a stream that is neither an event stream
  nor asked for trailers included: its head names `X-Agent402-Receipt-Url` (`RECEIPT_URL_HEADER`), keyed by
  `receiptFetchKey` (the settlement; a random token for a batched payment, whose settlement can be shared),
  and once it finished 200 the receipt is kept in table `streamed_receipts` (same store) for free
  `GET /api/receipt/<key>` (rate limited 60/min, 1200/hour per address; 404 unknown, 400 malformed),
  deleted after `RECEIPT_FETCH_DAYS` (30) or past `RECEIPT_FETCH_MAX_ROWS` (500,000) by the hourly sweep,
  the newest `RECEIPT_FETCH_MEMORY` (2000) also in memory; a credits stream, whose debit lands at the end,
  names a random token in its head (the signer's `pendingRail`, `pendingReceiptRailOf` in server.js) and is
  kept under that token and its debit id. Nothing for a call `receiptFieldsOf` does not sign. A card-bought report is signed at delivery
  (`createCheckoutReceipt`, rail `card-checkout`, stored on the record, shown on `/r/<session>` and in the
  ready email; none on a 100%-off session). A monitor subscription's paid period, the first and every
  renewal, is signed once its payment is final (`createSubscriptionReceipt`: rail `card-subscription` on
  `invoice.paid` with an amount paid, rail `mpp-subscription` on a confirmed Tempo transfer, never on an
  attempt); the answer digest covers a canonical period statement shown beside it. The last
  `SUBSCRIPTION_RECEIPTS_KEPT` (3) are kept on the subscription record as `signedReceipts` (not in the
  issued-receipt store: no audit report reads them), shown on `/monitors/thanks`, the MPP status link and
  in each monitor email (the newest). The receipts a payer's audit report reads are kept in
  the issued-receipt store (`src/receipt-store.js`): table `issued_receipts` in the state database when
  `STATE_DATABASE_URL` is set, else the SQLite file `RECEIPT_STORE_DB` (default
  `/data/agent402-receipts.db` with a volume, `/tmp/agent402-receipts.db` without); a row holds the receipt
  and its lookup fields, never the request or the answer, and goes after `RECEIPT_STORE_DAYS` (400) or past
  `RECEIPT_STORE_MAX_ROWS` (2,000,000, oldest first); a write the store refuses waits in a queue of
  `RECEIPT_STORE_PENDING_MAX` (5000) and is retried, never on the serving path. The operator perf view
  (`/__operator/perf.json`) carries its counts as `receiptStore`. The audit report's JSON `refunds`
  block lists the paying wallet's own refund rows recorded in the window (`refundsForPayer`, newest
  `AUDIT_REFUNDS_MAX` 500; a read that fills inside the window reads `complete: false`), never netted
  from `totals` (`netted: false`); the CSV holds call rows only. The hosted MCP connector relays a paid result's receipt in
  `_meta["tools.agent402/receipt"]`; an async job keeps it in `result.headers`. No receipt on a 4xx/5xx, a
  refused settle, a free, trial or allowance answer, `/ref` or FREE_MODE, nor on a keyed
  idempotent replay (it carries no settlement header; the first receipt covers the same bytes). The
  implicit replay of a pending answer, which carries its PAYMENT-RESPONSE, is signed with `replay: true`. Header
  `Agent402-Receipt`: a compact JWS (`alg` EdDSA, `typ` `agent402-receipt+jws`, `kid`) over the record
  `{v,id,iss,iat,method,path,slug,requestSha256,responseSha256,priceUsd,rail,network,payer,settlement,replay}`
  (`requestSha256` = sha256 of `"<METHOD> <path>[?query]\n"` + `JSON.stringify` of the parsed body, `-`
  when empty; `responseSha256` over the bytes before content encoding; every string capped, the header
  under `RECEIPT_MAX_BYTES`). The payer is the one the books already record (the signed EVM
  `authorization.from`, else the facilitator's settle `payer`, the Tempo gate's proven sender, null on
  the card wire): no new personal data. Keys at `/.well-known/agent402-receipt-key.json`; free check at
  `POST /api/receipts/verify`; `verifyReceipt()` in the client package. The conformance `signedReceipt`
  cell reads `receiptsServed()` (key loaded AND signer mounted) and the rail being in `SIGNED_RAILS`;
  /trust and llms-full.txt offer receipts only under the same switch (`scripts/test-receipt-signing.js`).
  *Second signature (off unless `RECEIPT_PQ_SIGNING_KEY`):* `src/receipt-post-quantum.js`, ML-DSA-65 by Node's
  own crypto, over the receipt's payload as a detached JWS. 3,309 bytes (about 4,500 characters), so it is never put
  in a header: it is made when a receipt is kept (`src/receipt-store.js`, column `second_signature` in the
  receipt's own row), answered as `postQuantum` by `POST /api/receipts/verify` and as `postQuantumSignature`
  by `GET /api/receipt/<token>`; a receipt the store does not keep has none (`postQuantum: null`). Never sign
  a receipt a caller submits: its Ed25519 signature may be the forged one. `valid` and the document's `keys`
  never read it (`scripts/test-receipt-post-quantum.js`).
- **Receipt log (off unless `RECEIPT_LOG=on` with a receipt key; never in FREE_MODE):** `src/receipt-log.js` and its
  siblings. `signReceipt` tells one listener (`setReceiptSignedListener`) of every receipt signed, whatever signed it
  (the response signer, a card report, a subscription period, a router purchase); the log keeps only its hash
  (SHA-256 of the compact JWS) and a UTC day, in tables `receipt_log_leaves` and `receipt_log_days` (the state
  database, else `RECEIPT_LOG_DB`), never a payer, route, price or time. The hash is written on the next turn of the
  event loop, never on the buyer's path; a write the store refuses waits in a bounded queue (the status word
  `receiptLog` reads `backlog`), the shutdown flush writes the queue (`flushStateQueues`), and at every start
  `repairReceiptLog` adds any receipt the receipt stores hold from an unsealed day that has no leaf. The log's first
  day is the first UTC day that begins after the switch went on (`beginReceiptLog`). THE SERVER HOLDS NO KEY FOR THE
  LOG AND SENDS NO TRANSACTION: it seals each day and serves the root; a daily job outside it publishes
  (`scripts/receipt-log-publish-job.js`, `.github/workflows/receipt-log-publish.yml`). The hashing is fixed in
  `src/receipt-log-tree.js` (version 1: a leaf is `H(0x00 || tag || 0x00 || day || receiptHash)`, a node
  `H(0x01 || left || right)`, every tree 22 levels deep, the day root `H(0x03 || tag || 0x00 || day || tree root)`).
  THE COUNT OF A DAY IS NOT PUBLIC (`PUBLISH_DAY_COUNT` in `src/receipt-log.js`, one line): it is in no list, entry,
  proof or published text, and the tree hides it: a leaf's place is drawn with the day's own key (32 random bytes in
  the day row, read only by `dayKey`, never answered), a part of the tree with no receipt is filled with a keyed value
  that looks like any hash, and every proof is a place and exactly 22 siblings. `scripts/receipt-log-vectors.json`
  holds known roots made by an independent implementation; the server and the verifier package must reproduce them
  (`scripts/test-receipt-log-hardening.js`). A day row moves open, closing, sealed and never back: a leaf is written
  by one statement that reads the day row as open under a share lock and the close updates that row, so a close
  waits for a write in flight and a write after it adds nothing; the root is set once by the update that moves
  closing to sealed. A receipt whose hash arrives after its day closed goes to the earliest open day, and a verifier
  refuses a proof for a day before the receipt's own. A day is built `RECEIPT_LOG_CLOSE_GRACE_MINUTES` after it
  ends, under the lease `receipt-log-tick`, in slices that yield to the event loop, and its levels are stored
  (`receipt_log_levels`) so a proof reads 22 rows and builds nothing. A receipt is one text: `verifyReceipt` here, in
  `agent402-receipt-verify` and in the client refuses any other spelling of the same bytes (padding, white space,
  unused bits), and the log looks a receipt up in the form the signer writes (`canonicalJws`). A sealed day's leaves
  and level rows are deleted once it is older than `RECEIPT_STORE_DAYS` (the receipts' own period, no second
  number), a bounded number a pass; the day's root stays, a proof request then answers 410 `expired`, and a saved
  proof still checks. Public: `/receipt-log` and `GET /api/receipt-log` (day, root, where published),
  `GET /api/receipt-log/<day>` (the path the daily job reads), and `POST /api/receipt-log/proof` with `{ receipt }`:
  the signature is checked first, then the proof for that receipt alone is answered (10/min, 200/hour per address).
  Nothing lists receipts, and nothing is shown before a day is sealed. THE DAILY JOB writes one file a day to the
  branch `receipt-log-data` (`receipt-log/<year>/<day>.json`, written once, not changed by the job afterwards, never main) and, with the
  repository variable `RECEIPT_LOG_ONCHAIN=on`, sends one zero-value transaction from the canary burner to itself on
  Base whose data is `agent402-receipt-log:v1:<day>:<root>`. ONE TRANSACTION A DAY: the signed bytes are pushed to
  the data branch (`<day>.chain.json`) before anything is sent, and only recorded bytes are ever sent. The full fee,
  the chain's data fee included, is held under the cap by the transaction's own limits (`capPlan` in
  `src/receipt-log-chain.js`); below the balance floor, over the cap, with a transaction of the wallet waiting,
  after three signed in a UTC day (`MAX_SIGNS_PER_UTC_DAY`) or past the day's fee cap (`RECEIPT_LOG_DAY_MAX_USD`)
  nothing is signed. THE JOB'S OUTPUT IS PUBLIC (run logs, summaries and step outputs of a public repository): it
  prints no address, transaction id, balance, fee, cap or reason, only fixed lines such as "Signing is paused. See
  the operator notes."; reasons are in the functions' return values and behind `--detail`, which the workflow never
  passes (a test reads every line of every outcome). The job looks back 7 days, so after a longer outage a day may
  never be published, and the page says so. Public copy never says a root cannot be changed, that a dropped receipt
  would show, or that every receipt is in the log (a crash, a full queue or the day's cap can miss one): it says
  "the receipts it logged". AN OVER-CAP STOP HAS NO END DATE: a transaction that cost more than the cap in its record
  stops all signing until a person sets `RECEIPT_LOG_CHAIN_ACK` to its id or commits `<day>.chain.ack.json`; never
  give it a window or a time limit. THE BURNER IS SHARED: `BURNER_WORKFLOWS` in `scripts/receipt-log-burner-busy.js` lists every workflow
  that takes the key (a test holds it to the workflows directory), the `sign` and `send` jobs each run only after
  a fresh busy check found none of them queued or running, and they take the shared group only then, so
  the job never replaces a waiting run. A day being deleted answers 410 like a deleted one (the day row is marked
  `expiring_at` before the first row goes). The /privacy item (`src/receipt-log-legal.js`) prints while the switch
  is on or hashes are still held, dated by `RECEIPT_LOG_LEGAL_DATE` alone; with the switch off and hashes held the
  server keeps running the pass that deletes them (`receiptLogLeftoverPass`). The burner key is in scope of the one step that signs
  (`scripts/test-burner-log-guard.js`). Offline check: `verifyInclusion`, `readRoot` and `readRootFromChain` in
  `agent402-receipt-verify` (CLI `check-inclusion`, `read-root`) and `verifyReceiptInclusion` in the client package
  (`scripts/test-receipt-log.js`, `scripts/test-receipt-log-hardening.js`, `scripts/test-receipt-log-pg.js`,
  `scripts/test-receipt-log-server.js`).
- **Signed offers (off unless `OFFER_SIGNING_KEY`):** `src/offer-signing.js`. The key is a sibling of
  the receipt key in the same format (PKCS8 Ed25519 PEM, base64, one line) with `OFFER_SIGNING_KEY_ID`,
  `OFFER_SIGNING_KEY_VALID_FROM` and `OFFER_RETIRED_KEYS` for rotation; an unusable setting is logged
  `[offers] signing refused: ...` (never the value) and signing stays off. With a key (never in
  FREE_MODE) a 402 that carries PAYMENT-REQUIRED also carries `signedOffer` in its JSON body: a compact JWS
  (`alg` EdDSA, `typ` `agent402-offer+jws`, `kid`) over `{v,id,iss,iat,exp,method,resource,accepts}`,
  `iss` the server's did:web, `iat` and `exp` unix seconds (`OFFER_TTL_SECONDS`, default 300),
  `accepts` one digest per accept: 16 bytes of sha256 over `scheme\nnetwork\nasset\npayTo\namount`
  as the accept states them (never case-folded). One digest per accept, so the compact header's
  shorter list still verifies. Body only, never a header: Node's client refuses
  more than 16,384 bytes of response headers and the largest 402 leaves about
  1,000 (`scripts/test-challenge-size-sessions.js` holds every 402 to 15,484 with the edge's own
  headers counted). Every header and every other body field is unchanged; PAYMENT_REQUIRED_BODY=off
  turns offers off with the mirror, and `/ref` and `/aws` answers (mounted before it) carry none. Cost: one signature per
  (method, PAYMENT-REQUIRED value),
  reused until half its life is gone (a Map read per 402; the cache holds at most 4,000 offers).
  The mirror (`src/payment-required-body.js`) asks for the offer at res.send, from the full header
  value, before the compact swap. Keys at `/.well-known/agent402-offer-jwks.json`
  (a JWK Set, retired keys included) and `/.well-known/did.json` (did:web, one verification method
  per key); free check `POST /api/offers/verify` (60/min, 1200/hour per address); the three routes
  exist only with a usable key. `verifyOffer` is pure (node:crypto only) for a verifier package to
  import. Not signed: the MPP challenges (each is HMAC-bound and per request). The llms.txt line reads
  `offersServed()`. Suite: `scripts/test-offer-signing.js`.
  *Never a header again:* with every rail and the three Lightning wires on, the largest 402 sits about
  110 bytes under the budget below, and an offer header (even one digest) is several hundred;
  `scripts/test-402-header-budget.js` boots with offers and their second signature on and fails any
  402 that names an offer header or carries any part of either signature in its header block.
  *Second signature (off unless `OFFER_PQ_SIGNING_KEY`, read only while the Ed25519 offer key signs):*
  the receipts' ML-DSA-65 signer (`src/receipt-post-quantum.js`, `signPostQuantum` with typ
  `agent402-offer-pq+jws`) over the offer's own payload part as a detached JWS, made and cached with
  the offer, carried as `signedOfferPostQuantum` in the 402 body only (about 4,500 characters; a miss
  costs about half a millisecond more). Keys: `OFFER_PQ_SIGNING_KEY_ID`, `OFFER_PQ_SIGNING_KEY_VALID_FROM`,
  `OFFER_PQ_RETIRED_KEYS`, the receipt PQ key's format under the `OFFER_PQ_` names, a kid never shared
  with an Ed25519 offer kid; published in the JWK Set's `postQuantum` member (the receipt key
  document's shape; `keys` stays Ed25519 only) and as `AKP` verification methods of the did:web
  document. The free check takes `postQuantumSignature` and answers `postQuantum` (null when none is
  sent; no field while no key is published); `valid` never reads it. `verifyOfferPostQuantum` is pure
  given the published keys. A relayed refusal (`withoutPaymentRequired`) drops both fields.
- **Refund terms document:** `/.well-known/agent402-refund-terms.json` (`src/refund-terms-doc.js`,
  path in `src/refund-terms-path.js`): per rail the conformance rows' `settleAfterAnswer`,
  `hangupForgiveness` and `refundOnChargedFailure` cells with `chargedOnErrorAnswer` derived from the
  first, plus rules read from the running switches (`HANGUP_FORGIVE`, the lasting-effect list,
  `CREDITS_SALES` for the refund route, card checkout) and the refund families held to
  `scripts/refund-run.js`'s own constants (`scripts/test-refund-terms-doc.js`). No budget, cap or dollar
  figure is published. Linked from the 402 `payment` block, `/api/pricing` and the conformance document.
- **Payer screening per rail:** `src/payer-screen-rails.js` `PAYER_SCREEN_RAILS` names the identifier
  each rail screens; every conformance `sanctionsScreening` cell carries it as `identifier` (null on
  MPP card, credits and card checkout, which carry no payer address). Tempo through the relay (the
  default) screens the payer addresses the credential names before the relay is asked and the
  relay's settled sender after (`relayPayerScreen`, hooked in `validateTempoCredential`); a push
  (`hash`) credential's sender is read from the chain after the relay confirms it and screened
  before the hash is claimed (unreadable: 503 `payer-unreadable`, not claimed), and a blocked
  wallet's landed push is booked owed (`push unclaimed: wallet blocked`, no charged failure),
  unlike a sanctions refusal, whose funds are never booked; no list
  loaded serves unscreened and counts it (operator view `tempoRelay`). Only Tempo direct mode and the
  `/ref` copies (the strict x402 screen) fail closed; the `/aws` front door names no payer address, so
  it has no screen. A payer not on the list is never refused (`scripts/test-payer-screen-rails.js`).
  The x402 EVM screen reads the payload fields `X402_SCREENED_FIELDS` lists
  (`src/x402-payer-screen.js`), one list per table row: a scheme whose payer sits in another field
  (channels: `channelConfig.payer`, its `payerAuthorizer`, a Permit2 deposit's funder, on the
  deposit, every voucher call and a refund request) is added there, to its own row of
  `PAYER_SCREEN_RAILS` and to `x402ScreenKey`, in the change that offers it; the suite refuses a
  listed address at every listed field with an unlisted control. An EVM payment none of whose
  fields reads is served and counted (`servedUnscreened`, `unreadablePayer` on the operator view).
- **A card capture with no answer:** `settleStripeCredential` (`src/mpp-stripe.js`) reads what the
  capture sent and got back. Definitive (nothing sent, a 4xx from Stripe other than 408 or 409, a
  PaymentIntent in a state that took no money): the card gate's 402 says the card was not charged. Anything else is
  sent once more under the same idempotency key (each send is one HTTP attempt, no SDK retry): a
  succeeded PaymentIntent is served as paid; an outcome still unknown answers 402 with
  `STRIPE_UNCONFIRMED_TEXT` and is booked in the refund ledger after the answer is written
  (`unconfirmedCaptureDebt`, wire `mpp-stripe`). The credential stays spent either way. A new
  failure shape is unconfirmed unless it is proven to take no money; so is a FIRST send Stripe
  answers from an earlier request's idempotency record (`replayed`), booked under that
  PaymentIntent. The first send waits `STRIPE_CAPTURE_TIMEOUT_MS` (20 s), the second
  `STRIPE_RESEND_TIMEOUT_MS` (10 s), inside the CDN's 100 s window; Stripe's error text is logged
  through `scrubStripeErrorText` (no idempotency key, no payment token). The leased pass
  `stripe-unconfirmed-readback` (`src/stripe-unconfirmed-readback.js`, read-only on Stripe) reads
  each unconfirmed row's PaymentIntent back: canceled or failed voids it, succeeded with a sale
  booked under it voids it, succeeded without one keeps it owed noted "confirmed charged".
- **A Redis that stops answering is skipped by the counters:** after one counter command with no answer inside
  `SHARED_LIMITS_OP_MS`, `src/shared-limit.js` and `src/shared-limits.js` are answered as while Redis is away for
  `SKIP_MS` (5 s), then one PING asks again in the background (no answer doubles the skip, to `SKIP_MAX_MS`, 30 s). The
  replay guard, settlement claims, vouchers and every other claim that must be shared are not skipped
  (`getSharedRedisClient`, their own bounds and refusals; `scripts/test-shared-limit.js`, `scripts/test-redis-restart.js`).
- **Replay guard:** `src/replay-guard.js` claims a payment credential (x402 nonce, Tempo, Stripe)
  in Redis while its call runs; the claim is renewed every 30 s until settle or release, so a
  route that outlives the claim's expiry cannot run twice on one payment. Every command the guard
  and the mppx replay store (`src/mppx-store.js`) send is bounded (`boundedRedisClient` in
  `src/bounded-redis.js`, `SHARED_LIMITS_OP_MS`, loop time), so a connected Redis that stops
  answering reads as unreachable instead of holding the call (a paid x402 call answered in about
  6 s with Redis stopped, where it waited past 30 s before). The commands of a claim the route
  requires (`begin` with `requireShared`) have a longer bound of their own (`REPLAY_CLAIM_OP_MS`,
  default 5 s, never under `SHARED_LIMITS_OP_MS`; `REQUIRED_CLAIM_OP_MS`): a store that pauses for
  less than that and then answers is waited for and the call is served, and one that stops
  answering is the 503 below once the claim's command it did not answer passes that bound (the
  call's store steps before the claim, such as the idempotency claim, keep the short bound each). A
  claim that was sent and never answered is dropped by its own token (it may land late); the drop
  is sent and not waited for, and on one connection it runs right after the claim, so the retry of
  that payment is not read as in flight. The idempotency store's in-flight claim
  (`src/idempotency-store.js`) is written under a token of its own and dropped the same way, so a
  call refused this way and sent again as is runs once the store answers, never a 409 for the
  claim's life. With Redis configured
  but unreachable, a paid call is refused 503 with `Retry-After` before any payment is taken (x402
  dispatcher, Tempo gate and card gate, each through `sharedClaimRequired`) on a long-running or
  composite route (`isLongRunningSlug`), on a route whose run costs something real upstream
  (`hasUpstreamCostPerCall`, `src/upstream-cost-class.js`, read from the tool's own definition:
  model-backed, spends our wallet, buys from an outside seller, or priced by its own quote;
  `scripts/test-replay-topology.js`), and on any route while another container may be serving
  (`src/replay-topology.js`: more than one replica configured, inside `DEPLOY_OVERLAP_SECONDS` of
  listen, default 120, anchored by `markListening` from the listen callback, else import time, or
  draining, read from `drainSignal()`); a lone container past that window serves every other fast route on a
  per-process claim, so a store outage does not stop sales; each such claim is counted (`claimFallbacks`
  on the operator view of the replay store word). Every granted x402 call's consumed mark
  is held while its authorization stays valid (`validBefore` plus a margin, never under the default
  hold): the gateway cache reader (`src/gateway-cache-scope.js`) takes a still-valid authorization
  the guard does not hold as its payer's proof, so a settled mark must not lapse first. A settled
  call's mark is held to its `validBefore` however far out, up to the hard bound
  `MAX_SETTLED_MARK_HOLD_MS` (100 years, the furthest any `validBefore` is read) after its settle;
  the reader takes no authorization that has been valid for longer than that bound, counted from its
  `validAfter`, the epoch included, so the guard holds every settled authorization the reader could
  take. That is one long-lived key per settled payment that signs such a window: a nonce payment
  writes nothing under its earlier key name (`n:`; only an untagged consumed mark the build from
  before the key change held to its `validBefore` is still read there, until its own TTL ends it),
  and a header-hash family's tagged twin (`c:`) ends `MAX_SETTLED_VALIDITY_HOLD_MS` (30 days) after
  the settle at the latest, as does the stored answer of an unconfirmed settlement. A grant that was not settled (`grantedUnsettled` in
  `src/hangup-settlement.js`: a forgiven hang-up, a first-call allowance) is held to its
  `validBefore` in full, since that authorization is still live on chain. The call site is
  `consumedHoldFor`; a longer hold is a longer TTL on the same writes
  (`scripts/test-replay-consumed-hold.js`, on Redis). The 503 when the store is unavailable carries
  `Retry-After` 5 (the claim's own bound, `REQUIRED_CLAIM_OP_MS`). A granted call (any 2xx except the
  async front's 202) consumes its payment (`scripts/test-replay-consumed-2xx.js`).
- **Hang-up ticket settle:** the dispatcher settles a forgiveness ticket when the response's outcome
  is known (`onResponseEnd`), never at the close itself; a payment channel's ticket at the close; one
  in-flight window as the backstop (`scripts/test-hangup-claim-wait.js`).
- **Per-chain price floors:** `src/network-floors.js`. Every accept is priced through
  `priceForNetwork` (`src/payments.js`: list or per-request quote, plus the chain's
  `NETWORK_PRICE_PREMIUMS` premium, raised to its floor). No chain has a floor by default,
  eip155:4663 included (it quotes the list price like every chain); `ROBINHOOD_MIN_PRICE_USD`
  sets one there (unset or "0": none) and `NETWORK_PRICE_FLOORS` on any chain. A floor is static
  so the paid retry re-derives the same amount. Our own relayer pays the gas of what it settles,
  so it takes a sale only when its amount is at least `ROBINHOOD_RELAYER_MIN_PRICE_USD` (its
  default is in the code; "0" any price; `covers()` in `src/robinhood-relayer.js`): under it the relayer refuses
  with nothing sent (`own_relayer_below_minimum`), the gas order asks the facilitator instead of
  it, and the outage read books the authorization without submitting, so a refusal from the
  listed facilitators stands as the buyer's 402 and the x402 payment is not settled
  (`scripts/test-own-relayer.js`, `scripts/test-rh-outage.js`). The settlement-gas row
  ("price floor") on 4663 compares gas to that minimum when the relayer is on and no floor is set.
  Ink (eip155:57073) has no floor by default; with `INK_RELAYER_KEY` our own Ink relayer pays the
  gas of what it settles and takes a sale only at or over `INK_RELAYER_MIN_PRICE_USD` (default in
  the code, withheld from the reference; "0" any price), the same refusal with nothing sent; a
  per-settlement fee is a premium.
  A floored network, or one with a premium above zero, is never offered `upto` (the boot gate refuses it). /api/pricing (`minPriceUsdByNetwork`), llms-full.txt,
  the chain page and the guides read the same floor; `payment.premiumUsdByNetwork` there publishes
  each chain's premium, and llms.txt, openapi and MCP `payment.info` read the same map. Sales, hang-up debts and charged-failure
  debts on an x402 settle book what the buyer paid on that chain (`src/paid-price.js`: the
  amount signed on an EVM rail, else the gated price through `priceForNetwork`), so revenue
  reads the premium and the floor and a refund repays what was paid.
- **`upto` and Permit2 gas sponsorship (both off by default):** `X402_UPTO_NETWORKS` (CSV of
  CAIP-2 ids, or `all`) offers `upto` beside `exact` on each listed EVM network a routing
  facilitator advertises upto for at `/supported` (`src/payments.js`, `scripts/test-upto-scheme.js`).
  Arc (`eip155:5042`) is a member only when named (`all` never adds it); named, the Circle client
  lists Circle's Arc upto kind and preflights a Permit2 payment locally (signature under Permit2's
  domain, upto proxy as spender, our payTo and Circle's facilitator in the witness, the ceiling equal
  to the quote on verify and at or above the settle amount), and books a pending settle under its
  Permit2 nonce in 32-byte form. `X402_UPTO_GAS_SPONSORING` (`on` = `eip2612GasSponsoring`; or a CSV
  that may add `erc20ApprovalGasSponsoring`) declares the key in `PaymentRequired.extensions` on a
  per-request priced `/v1` route, or a route that takes only upto for some bodies (`paymentRefusal`:
  room-types-batch, policy-finder; `declaresUptoGasSponsoring`), that offers upto, only when the first facilitator advertising upto
  on EVERY offered upto network lists the key in its `/supported` `extensions`; the declaration is
  the SDK helper's `info` without its schema (header budget). `/supported` is read again every
  `X402_UPTO_GAS_REFRESH_MS` (10 minutes; a fresh request past the memo): a key declared at boot is
  withdrawn from each declaring route's extensions object in place when a settler stops listing it
  and put back when it lists it again, a round with an unreadable client changes nothing, and a key
  not declared at boot is never added (its bytes were not fitted) (`createGasSponsoringRefresher`). Sponsorship moves each payment's own Permit2
  approval's gas to the facilitator; the settled amount is still the meter's, capped at the quote
  (`src/upto-gas-sponsoring.js`, `scripts/test-upto-gas-sponsoring.js`). A payment asks for
  sponsorship when a sponsoring key's `info` carries any field of the signed approval (the 2612
  permit's from, asset, spender, amount, nonce, deadline and signature; or `signedTransaction`)
  with a value other than null, and one whose signed field is not a string is refused before x402
  verification, so nothing settles (`gas_sponsoring_malformed`: the facilitator coerces such a field); a copied route declaration
  asks for nothing. An eip2612GasSponsoring permit whose amount is not the payment's own
  (`permit2Authorization.permitted.amount`; agent402-mcp 0.23.2 signed the largest uint256) is refused before x402
  verification, uncharged (`gas_sponsoring_permit_amount`, `sponsoredPermitMismatch`): the payment contract
  would refuse it; an equal amount and a payment with no sponsoring are judged as before. A 412
  `permit2_allowance_required` answer (x402 core's status for a short allowance) is kept in the payment refusal
  record under that reason (`src/payment-refusals.js`). One that asks is refused before x402 verification, uncharged,
  unless it pays on the upto scheme, the key is declared now and the day reads open (no place taken
  there); after a verification that passed comes admission, the only gate: the request's own place
(`__uptoGasPlace`: its verified payer and client network, `clientNetworkOf`: IPv6 /48, IPv4 /24; a
payment with neither, or with no request to follow, is refused there) is judged on approvals booked in
`X402_UPTO_GAS_SPONSOR_DAILY_MAX` (default 500, rolling 24 h, shared store plus this process's copy)
PLUS the places runs in flight hold in this process. A payer runs or waits with one at a time
(`gas_sponsoring_one_at_a_time`) and books at most `X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY` (default 20) a day; a network books and
holds at most `uptoGasNetworkDaily(cap)` together (a twenty-fifth of the cap, at least one: 20 of 500),
and the last `uptoGasReserve(cap)` places (a fifth: 100 of 500) are kept for networks with none booked or held
today (`gas_sponsoring_used_today`). Runs in flight from one provider block (`clientBlockOf`, from the
same limiter key: IPv6 /32, IPv4 /16; `providerBlockKey` in `src/rate-limit.js`) hold at most
`uptoGasBlockHeld(cap)` places at once (a tenth of the cap, never under the network share: 50 of 500),
however many networks inside it they use, so holding the whole pool with long uncharged runs takes ten
blocks and a caller from another block is admitted at once; held places only, booked ones stay per
network. A payment whose places are all held by runs in flight waits up
to `UPTO_GAS_WAIT_MS` (20 s; then `gas_sponsoring_busy`); a freed place goes to the waiter whose
block, then network, holds the fewest in flight, then the first to arrive, so runs that end uncharged never keep a
waiting caller out. A place admitted is never refused at the settle (no settle-time hook judges the
budget). agent402-mcp signs the sponsored permit for the accept's amount
(`mcp/x402-schemes.js`): the upto payment contract's settleWithPermit takes a permit only when its value
equals the permitted amount, so a sponsored approval covers one payment, a wallet that has not approved
Permit2 itself asks on every call whose allowance is short (a settle below the ceiling can leave enough for a cheaper
next call), and one that has approved it asks for nothing (`mcp/test-upto-permit.js`
runs the reference facilitator verify on the package's payload). Concurrent sponsored calls from one wallet share its
USDC permit nonce, so only one sponsored payment per payer runs at a time (the one-at-a-time rule above); a second that
verified against a stale nonce fails its x402 settle, uncharged. agent402-mcp queues its own sponsored payments per
wallet (`takeSponsoredTurn`: the next starts after the previous paid call ends; a payment with no permit takes no
turn), and a sponsored payment refused `permit2_allowance_required` (402 or 412) is paid again once, after at most
`SPONSORED_RETRY_BOUND_MS` (2 s) for the nonce to read fresh, with a fresh read and signature and its amount held once. A place is booked, once, under its own payer and
network, by an afterSettle note when the settle succeeded with a transaction, by a recovered settle
(`settledByRecovery`), or by an unrecovered failure that may still land (`settleMayStillLand` in
`src/late-settlements.js`: a late-settlement entry, or a `settlement_pending` answer a pending book such as
`src/circle-pending.js` reconciles later and may read landed); it is
given back when its run ends unsettled (`onVerifiedPaymentCanceled`, an unrecovered failure, the
response finishing, a buyer gone while it waited; a buyer gone mid-run keeps it until the run ends,
`UPTO_GAS_HOLD_MAX_MS` the backstop). Every refusal leaves the x402 payment unsettled and
  the route's offer (its upto accept included) as it is, and puts how to approve Permit2 and pay
  with no sponsorship in the 402 body through the verify hint (`remember`, retry
  `rebuild-payment`); a wallet with its own allowance is always served. At the cap the
  refresher stops declaring (`open`) (`src/upto-gas-budget.js`, `scripts/test-upto-gas-budget.js`). An upto accept past the first
  and the declaration are charged to the route's 402 budget (`uptoChallengeBytes`), so Arc upto and
  sponsoring on shrink about 320 listings; a route still over budget keeps every exact accept and one
  upto accept on the first network that is not explicit-only (Base; `uptoNetworkKept`), whatever the
  list order, and declares no sponsoring. The upto set and the keys are read from `/supported` at boot
  only (a restored rail does not re-read them): a facilitator change takes effect at the next restart.
  The preflights read only string payload fields (`txt` in `src/circle-shapes.js`) and refuse an
  EIP-2612 permit with any permit field but no matching `from`
  (`scripts/test-evm-preflight-inputs.js`).
- **x402 payment channels (`batch-settlement`, off by default):** `src/batch-settlement.js`.
  `X402_BATCH_SETTLEMENT_NETWORKS` (CSV of CAIP-2) offers a `batch-settlement` accept LAST, at the
  exact accept's price, payTo the treasury, on each listed network in the plain EVM offer that a
  routing facilitator's `/supported` lists the kind for AND the scheme's own
  `validateFacilitatorSupport` accepts (a receiver authorizer the facilitator holds; we hold no
  authorizer key). Checked at boot only, before registration: a kind @x402/core rejects at
  `initialize()` would refuse every rail. Refused (logged `x402 batch-settlement: REFUSING`): a floor,
  a premium, no durable store (Redis via `REDIS_URL`; `X402_BATCH_SETTLEMENT_STORE=memory` names the
  single-process store), an unpriceable asset. Never on identity-bound, lasting-effect or
  `x402EvmOnly` routes. Never withheld for a listing's room (until 2026-12-14 it was, silently, on
  most routes): its bytes (`BATCH_ACCEPT_JSON_BYTES`) are counted before the Gateway judgment,
  and a 402 past 16 accepts gives the Base channel up first, then the Gateway batched accept on
  Arc (`CAP_DROP_FIRST`, `src/accepts-cap.js`: each leaves the same way to pay on the 402 by
  another accept, and neither takes a network off it). `acceptsWithheld` on `/api/gateway-status` (none / withheld) compares every
  route's configured accepts with the ones it announces, and the boot log warns on a withheld one;
  `scripts/test-402-header-budget.js` boots with the channel, CASHCAT and Lightning on and fails on
  any configured accept left off without a word. Money path: the
  scheme commits a voucher's charge in its beforeSettle hook, which @x402/core runs after every manual
  hook (hang-up, blocklist, settle-sent), and only for a handler answer below 400; one admission per
  channel (lock); a replayed voucher fails the running-total check. A metered override charges less
  than the signed cap (`isMeterable`). Books: a sale per committed call, wire `x402-batch`
  (`settlementKindOf` offchain), tx null. A hang-up after the commit credits the channel back
  (`creditHungUpBatchCall`); a credit the channel cannot take is booked owed under
  `batch-hangup:<uuid>`. Claim, settle and idle refund run per network under a lease
  (`X402_BATCH_CLAIM_INTERVAL_SECONDS` 300, `X402_BATCH_REFUND_INTERVAL_SECONDS` 900,
  `X402_BATCH_IDLE_REFUND_SECONDS` 86400); a claimed batch is settled to payTo in the same pass or
  the next. `/api/rails` `batchSettlement`, `/api/pricing` `payment.paymentChannels` and
  `acceptKinds`, and the llms.txt line appear only while offered. Suite: `scripts/test-batch-settlement.js`.
- **MPP session payments (`tempo` `session`, off by default):** `src/mpp-sessions.js`, state in
  `src/mpp-session-store.js`. On only with `TEMPO_SESSION_OPERATOR_KEY` (the operator every channel
  names: it signs settle and close and pays their fees; never the payTo's key, refused when it is),
  `MPP_SECRET_KEY`, a Tempo receiving address and a durable store (the state database, else Redis;
  `MPP_SESSION_STORE=memory` names the single-process store); anything short is logged
  `[mpp-session] REFUSING` and nothing mounts. The method is mppx's `tempo.session()` over the
  TIP-1034 channel escrow, charge on acceptance; the gate is mounted before the Tempo charge gate,
  the challenge appender before the other appenders so its challenge is last, and left out where
  PAYMENT-REQUIRED and WWW-Authenticate would pass `SESSION_402_HEADER_BUDGET_BYTES` with it. The
  gate checks that
  the challenge is ours (HMAC, realm, expiry, currency, payTo, chain, canonical escrow, our operator,
  no fee sponsorship) and priced at or above the route, runs the route's input check, screens the
  payer and voucher signer (`relayPayerScreen`), validates, applies the caps, then holds the price.
  Money path: the hold is one store update that accepts the voucher and adds the price to `spent`
  (a content voucher must raise the accepted total, so a credential sent twice buys once; two calls
  at once cannot spend the same headroom); a final 200 (`isBookedAnswer`, `src/chargeable-answer.js`: the one answer the sale booking books; a 3xx is not kept) keeps it, any other final answer credits it
  back once (`creditMppSessionCall`, idempotency key per call), and a credit the channel cannot take
  is booked owed under `mpp-session-credit:<uuid>`. Settlement submits the largest accepted voucher
  at or below `spent`, so a hold given back is never collected. A hang-up before the first byte
  takes a forgiveness ticket like an x402 channel call (`mppSessionHungUp`): credited on a granted,
  abandoned ticket, else booked owed under `mpp-session-hangup:<uuid>`. A credit attempt has four
  outcomes (credited, declined, capacity, unknown) and one helper, `decideHold`, decides the hold
  from it on every path (the suite's source guard holds every hold removal to it): a refusal
  (declined, or capacity: the channel's credit markers are full) is booked once under
  `mpp-session-credit:<uuid>` (a `booking` claim, the row, then `booked`; a `served` mark for a 200)
  and only then leaves; unknown books nothing and stays for the sweep (a 200's hold marked `served`
  on its row, decided by the sweep as served). Capacity is never retried and is no store fault. The
  acceptance step counts the channel's live credit markers plus its holds in flight (`a402Held`,
  one entry per accepted call, written in that step) and refuses at 1,024, like an over-limit session;
  the credit step trades the entry for its marker, every other end takes it off (`releaseHeld`), and
  the sweep recounts entries whose call left no hold and no record. A buyer already gone
  before the route starts gets the hold back with no ticket (`releaseMppSessionCall`: nothing ran).
  An answer the idempotency store served again (`X-Idempotent-Replay`) gives its hold back too. A
  session refusal's charge statement is the shared `NOT_CHARGED` sentence, never typed words
  (`scripts/test-copy-absolutes.js`).
  Every hold is listed in the store (`holds`) from the hold to its outcome, naming its owner (the
  process) and a lease the serving request renews while the route and its answer run (a third of
  `min(60, MPP_SESSION_HOLD_STALE_SECONDS)` seconds). One older than
  `MPP_SESSION_HOLD_STALE_SECONDS` (600) AND past its lease (a process that stopped mid-call) is
  given back by the sweep, once; age alone never gives back a running call. The sweep marks the
  hold `reclaimed` in one atomic list update (`holds.update`, every backend) before it credits; a
  200 keeps its hold only by an atomic removal that finds no such mark, and one that finds it
  charges the channel again under `a402-recharge:<call id>` after the credit (status `unrecovered`
  when it cannot). Books: one sale per kept
  call at the challenge's price, wire `mpp-session` (`settlementKindOf` offchain), network tempo,
  tx null, payer the channel's payer; the request carries `tempoSettling` and `tempoSettled` so no
  other gate runs, and `mppSessionCallOf(req)` is what tells it from a Tempo charge. Receipt: rail
  `mpp-session`, settlement `<channelId>:<callId>`; `Payment-Receipt` on a 200 only. Never on
  identity-bound, lasting-effect, seller-paying, spends-before-settlement, settle-first, metered,
  long-running, model-backed or `x402EvmOnly` routes (`mppSessionEligible` in server.js), nor above
  the channel cap; `MPP_SESSION_SLUGS`, when set, narrows it to its slugs plus the named polling list
  (`MPP_SESSION_POLLING_SLUGS`, `src/mpp-session-slugs.js`: polling reads that pass the predicate and owe no unread
  share; the server suite holds each one offered and every such repeat-use tool listed). Caps on spend accepted and not yet settled:
  `MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD` (2; over it the gate settles in line, bounded),
  `MPP_SESSION_PAYER_MAX_UNSETTLED_USD` (5), `MPP_SESSION_PAYER_MAX_CHANNELS` (4),
  `MPP_SESSION_GLOBAL_MAX_UNSETTLED_USD` (50). The challenge suggests a deposit of
  `MPP_SESSION_SUGGESTED_DEPOSIT_USD` (1, at least 0.01) or ten calls, whichever is more; the health read
  marks the operator low when its fee balance is under `MPP_SESSION_OPERATOR_LOW_USD` (0.5). A cap, an ineligible route or a signing halt never
  refuses the buyer: the credential is set aside, the request goes on unpaid, and its 402 carries
  every other offer with the session one left out and the reason as problem+json. The sweep
  (`runMppSessionSweep`, one holder by lease, every `MPP_SESSION_SWEEP_SECONDS` 120, at most 300:
  a payer's close request matures after 900 s) runs mppx's `superviseCloses` first, then walks the
  holds, acceptance records and open channels' holds in flight in id-ordered pages on a time budget
  (half the interval), resuming where it stopped; a record's hold is read per record, never from a
  list snapshot, and the open and settlement lists are read in full, a page at a time (Redis keeps
  each list's ids in a sorted index beside its hash, so a page is bounded by the page; a page rebuilds
  the index from the hash when the counts differ or when it meets an indexed id with no field (another
  writer's add and removal with equal counts), reads itself again, so it is short only at the list's end,
  and tells the walk, which then reads again from the start once). A close request is
  answered with a payee close that captures spend and returns the rest, open channels settle at
  `MPP_SESSION_SETTLE_MIN_USD` (0.25) or after `MPP_SESSION_SETTLE_INTERVAL_SECONDS` (600), ended
  channels leave the open list, and a deposit that left before its spend was captured is logged
  `UNRECOVERED` and holds the word at attention for a day. `/api/gateway-status` `mppSessions`
  (present only while the switch is set): ok or attention; the status Worker and the heartbeat
  page on attention under `mpp-sessions`. `/api/rails` and `/api/pricing` `mppSessions`, the
  llms.txt line and the 402 challenge appear only while offered; `GET /api/mpp/session/<channelId>`
  gives a channel's totals (no payer, no call list). Not offered: streams, fee-sponsored opens,
  configurable-account vouchers, reusable challenges, the HEAD bootstrap, a server-started idle
  close (a channel has no expiry; the payer closes it, through this server or on chain). Suites:
  `scripts/test-mpp-sessions.js` (also on Postgres and Redis) and `scripts/test-mpp-sessions-server.js`.
- **Solana structure check (off unless `SVM_STRUCTURE_CHECK`):** `src/svm-structure-check.js`, a beforeVerify
  hook after the funding hold. `observe` counts payments whose own bytes prove they cannot settle here (no
  transfer, none to our token account, under the price, a transfer its owner did not sign) and changes nothing;
  `refuse` also answers them 402 `invalid_svm_payment_structure`. Whatever the bytes do not decide passes to the
  facilitator (unparsed, a program it does not know, as a smart wallet's, a lookup table, an overpayment). Counts:
  `svmStructure` on `/__operator/perf.json`; `disagreed` (named here, verified there) must read 0 over real traffic
  before `refuse` is set. The public `alert` word reads `disagreed` while a disagreement sits inside the last
  `SVM_DISAGREE_WINDOW_MS` (24 hours), then ok again, restarts included. The operator's `kept` is the total across
  restarts, per UTC day for `SVM_STRUCTURE_KEEP_DAYS` (state document `svm-structure-counts`): decide `refuse` on `kept.read`
  and `kept.disagreed`, never on the process totals beside it. A rule added to it needs a shape in `scripts/test-svm-structure-check.js` that the
  reference facilitator judges the same way.
- **Solana funding refusals:** `src/svm-funding-refusal.js` words a Solana verify refused for no USDC
  account or too little USDC (`retry: fund-wallet`, Retry-After `SVM_FUNDING_RETRY_AFTER_S`, default 300)
  and, after `SVM_FUNDING_HOLD_AFTER` (3) such refusals per wallet and source account in
  `SVM_FUNDING_WINDOW_MS` (10 min), answers from a beforeVerify hold lasting the Retry-After, shared
  through shared-limits; a valid verify clears it; `SVM_FUNDING_THROTTLE=off` disables the hold.
- **Verify refusals, said and logged:** a verify refused for funds carries `reason`
  (`insufficient-funds`, or `no-token-account` for no USDC account on Solana, no trustline on
  Stellar, not opted in on Algorand), a sentence with the price, and `needs` (network, asset,
  base-unit amount and dollars from our own requirements, `needsOf` in `src/verify-hint.js`;
  Stellar amounts read at 7 decimals). On Stellar and Algorand the facilitator's message is read
  for the class, never echoed; on EVM only the reason code is. With no balance read (any EVM
  chain but Base) a reverted simulation is worded as either reading, never as a wallet that
  covers the price. The log line (`src/verify-failure-log.js`) carries `route=<slug>` and
  `payer=<first 4 characters>` (`0x` plus four hex on EVM, case kept, never the address), one
  bounded line, and prints `?` for any field that is not a string
  (`scripts/test-verify-refusal-reason.js`, `scripts/test-svm-funding-refusal.js`).
- **Algorand sub-cent offer gate:** `src/avm-sponsorship.js` drops the Algorand accept from
  sub-cent 402s while the facilitator cannot sponsor sub-cent settlement (fails open;
  a status row last updated in an earlier UTC month, or with an unreadable `updatedTs`, is
  not evidence; a pause a settle refusal set holds against headroom reads for
  `AVM_SPONSORSHIP_REFUSAL_HOLD_MS`; published on `/api/rails`, the only excuse the canaries
  accept for a missing sub-cent accept; `AVM_SUBCENT_GATE=off`).
- **First-call allowance:** `src/first-call-allowance.js`, off unless `FIRST_CALL_ALLOWANCE=on`: a wallet with no paid sale gets one unsettled first call (x402 EVM exact, a flagship or `FIRST_CALL_ALLOWANCE_SLUGS` route at or under `FIRST_CALL_ALLOWANCE_MAX_USD`), inside `FIRST_CALL_ALLOWANCE_DAILY_USD` and `FIRST_CALL_ALLOWANCE_IP_PER_DAY` (per `limiterKey(req.ip)`: an IPv6 /64 is one address) claimed on Redis before a balance read bounded by `FIRST_CALL_ALLOWANCE_BALANCE_MS` (default 1000); a call asking for a share link is never granted; the wallet key expires (`FIRST_CALL_ALLOWANCE_WALLET_TTL_DAYS`, default 400; a claim after 30 minutes), the state record does not; an onBeforeSettle `skip` leaves its 200 unsettled and unbooked; figures on `/__operator/refunds.json`, with `returnedPayers` (granted wallets with a later outside paid sale, and within 7 days; one batched ledger read per chunk, cached `FIRST_CALL_ALLOWANCE_RETURNED_CACHE_MS` (default 5 minutes), reported with the switch off). The `firstCallAllowance` word on `/api/gateway-status` (on, spent, unavailable) pages nothing: a store that does not answer grants nothing, so every call is paid as usual.
- **Returning-wallet price:** `src/returning-wallet.js`, off unless `RETURNING_WALLET_PRICE=on`: a
  request that names a wallet in `X-Agent402-Wallet` and proves it in `X-Agent402-Wallet-Proof`
  (`<unix seconds>.<signature>`, the wallet's EIP-191 signature over `walletProofMessage`: BASE_URL's
  host name, the route, the wallet, the seconds; `PROOF_SKEW_SECONDS` either way; one use without a
  payment and one with, kept in memory up to `PROOF_SEEN_MAX`; checked by `proveReturningWallet`
  before the gate prices the accept) is quoted the route's x402 EVM `exact` accepts
  under list (`RETURNING_WALLET_DISCOUNT_BPS`, default 1000, at most 5000) when that wallet has paid
  on `RETURNING_WALLET_MIN_PAID_DAYS` (default 3) distinct days inside
  `RETURNING_WALLET_WINDOW_DAYS` (default 30), a day counting only when the wallet spent at least
  `RETURNING_WALLET_MIN_DAY_SPEND_USD` (default 0.05, 0 counts every paid day, a value over 100 reads as the default) on it, and `RETURNING_WALLET_MIN_PRICE_USD` (default 0.001, 0 lifts it: no discounted quote goes under it and a route listed at or under it is never discounted),
  read from the sales ledger (cached per wallet for
  ten minutes, then dropped from memory, never stored; fresh reads bounded per minute per client
  address, `LOOKUPS_PER_ADDRESS_PER_MINUTE`, and across all callers, `LOOKUPS_PER_MINUTE`; past a
  bound an unknown wallet is quoted list, never refused, and a cached wallet keeps its quote). The
  discount is taken from the list price, then the chain's premium and floor apply: a chain at its
  floor quotes the list amount, and the gate notes each accept (`noteReturningWalletAccept`) so the
  402 names such chains (`atListOn`) or reads `applied: false, why: "price_floor"`. The hint only
  changes a quote: on the paid request the price is decided again from the authorization's `from`,
  any other payer is priced at list (a 402, nothing charged), and a refusing onBeforeSettle hook
  (`HOOK_NAMES.returningWallet`) aborts a discounted settle whose proven payer is not the quoted
  wallet. Never discounted (`returningWalletRouteRefusal`): a route priced per request, a metered
  or model-backed route, a route with lasting effect or one that spends this host's wallet, a slug
  in `REFERRAL_SLUGS` (the public route never undercuts its referral copy), our own wallets. Every
  other accept and every published price stay at list; an eligible route's 402 body carries
  `returningWalletPrice` (fields only, at most `OFFER_MAX_BYTES`; `why` is one word when a named
  wallet's quote did not change), and `/llms-full.txt` and the route's OpenAPI operation state the
  rule in prose, only while the switch is on; the Bazaar contract sweep runs a second pass with
  the switch on (lane test-unit-b4). A hint with no valid proof is never read against the ledger and
  reads `why: "unproven"` whatever the wallet's history, so its 402 is the same for every wallet;
  agent402-client (`walletSigner`) and agent402-mcp (`AGENT_KEY`) sign a fresh proof per paid call. `/privacy` and the manifest's data handling print one shared
  text (`returningWalletDataHandling`). Figures: `/__operator/returning-wallets.json`. Suites:
  `scripts/test-returning-wallet.js`, `scripts/test-returning-wallet-paid.js`.
- **Cheaper retry:** `src/cheaper-retry.js`, off unless `CHEAPER_RETRY=on` and `MPP_SECRET_KEY` is set (the token
  key is an HMAC derivation of it). On the fixed-price clip routes in `CHEAPER_RETRY_SLUGS` (`v1-videos-clip`,
  `v1-videos-clip-lite`, `image-animate-clip`, `v1-images-fast`, `v1-images-pro`) an x402 `exact` EIP-3009 answer on an EVM chain carries a
  signed token (`X-Agent402-Retry-Token` answer header and `cheaperRetry` on a JSON answer; `attachRetryOffer`, set
  through the answer-header recorder): payer digest, sha256 of the canonical served input, chain step, window end
  (`CHEAPER_RETRY_WINDOW_MINUTES`, 15), random id. With the token in the request header, the route's EVM exact accept
  is priced per request (`cheaperRetryQuote` in `acceptsForItem`): `CHEAPER_RETRY_DISCOUNT_BPS` (2000, at most 5000)
  under list, the one discount for every listed route, and every listed route's paid answer carries a token, so neither
  the offer nor its price shows what a route costs us. The cost check is internal (`retryCostAllows`: the route's
  worst-case upstream cost over `CHEAPER_RETRY_MAX_COST_SHARE`, 0.9; `clipRouteWorstUsd`, the private table): a retry
  it refuses, or whose worst case cannot be read, is quoted list and nothing says why; any other payer, input, route, expired, forged or used token,
  or a store that cannot answer quotes list (a lower payment then no longer matches: 402, nothing charged). A
  refusing onBeforeSettle hook (`HOOK_NAMES.cheaperRetry`) refuses a discounted settle whose signer is not the
  token's payer and claims the id once in the shared store (`cheaper-retry-used`); a second use is refused
  before its settlement. A retry's answer carries the next step up to `CHEAPER_RETRY_MAX_CHAIN` (2) inside the original's
  window. Suite: `scripts/test-cheaper-retry.js`.
- **Sponsored first call (a skipped charge):** `src/sponsored-listing.js` + `src/charge-waiver.js`, off unless
  `SPONSORED_LISTINGS=on`. A buyer's first call to a tool with a live campaign is held as a first-call-allowance grant
  of kind `sponsored` (`claimSponsoredFirstCall`, mounted after the first-call allowance and every gate, so a call holds
  at most one free grant) on the rails in `OFFER_RAILS`, at most `SPONSORED_ADDRESS_DAILY_MAX` (3) a UTC day per client address
  (`sponsoredAddressKey`: a keyed digest of `limiterKey(req.ip)`, counted in the claim's one update; no address, no grant); the campaign's budget pays list plus the fee, and the buyer
  is charged nothing. How each rail skips its charge on the grant's 200: x402 EVM, Solana, Stellar and Algorand
  `exact` through the allowance's onBeforeSettle `skip` (no facilitator call); a Tempo pull credential and a credits
  key ask `chargeWaived(req)` where they would broadcast or debit, beside the gateway-cache-hit branch, and take
  nothing when it answers true. `chargeWaived` is the one rule: a claimed grant on a waiving rail whose answer is a
  200 turns `served` (idempotent). `finishSponsoredFirstCall` (on the response end) reads it too before it reads the
  claim, so the close and the rail agree whichever hears the end first: served draws the budget, anything else gives
  the claim back. Refused rails (`OFFER_REFUSED_RAILS`: card, Lightning, a Tempo push or session, upto, permit2, batched; any other
  MPP credential) pay as usual. A campaign is `pending` (shown nowhere) until `POST /__operator/sponsored/verify` reads
  its DNS TXT record on the advertiser's domain (`src/sponsored-domain.js`); the legal name check's date and source are
  required at create. The budget's money is `src/sponsored-budget.js`'s (the campaign module records it only): a credits
  budget is taken off its key at create (`fundCampaign` in `src/credits.js`, once per campaign, given back if the store
  write fails), and when an ended campaign has no call in flight (`/end`, else the minute job) the unspent part goes back
  to that key (`returnCampaignFunds`), or, for a card budget or a key that cannot take it, is booked owed in the refund
  ledger (network `card` or `credits`, evidence `sponsored:<id>`), read by the refund alarm and repaid by a person. A
  credits key whose purchase is disputed (open, in review or lost: `campaignKeyDisputed`) is never owed it: the close books
  nothing (`dispute-settled`) and the minute job voids a row booked before the dispute (`voidDisputedBudgetOwed`;
  `scripts/test-sponsored-disputed-budget.js`). An
  advertiser's records are deleted `ADVERTISER_RECORD_KEEP_YEARS` (7) after its campaign ends (`pruneCampaigns`, daily,
  also with the switch off). Suites:
  `scripts/test-sponsored-listing.js`, `scripts/test-sponsored-credits-serve.js` (a booted paid credits call, both
  orders, the verify, the credits budget and the card's owed row).
- **Seller ads (a one-off card sale):** `src/seller-ads.js` (store, money, placement), `src/seller-ads-rules.js` (what an
  ad must pass), `src/seller-ads-copy.js` (every text), `src/seller-ads-routes.js`; off unless `SELLER_ADS=on` (`closing`
  runs paid ads out and sells none). An outside seller buys one labeled ad for its own service, `SELLER_AD_CENTS` for
  `SELLER_AD_DAYS` days, at most `SELLER_ADS_MAX` (5) at once and one per `operatorKey`. `checkout` runs every check
  (`evaluate`: the site proof by TXT record or `adProof` in `/.well-known/agent402-owner`, the endpoint's unpaid 402, the
  listing screen, the router's never-buy rules, sanctions names and payees), holds a place, then opens a Stripe session
  that expires before the hold. `claim` decides a session once in one store update, from any webhook delivery or the
  private page: kept, or owed back in full (no place, another billing country, a second payment, sales off), or held
  with a sanctions event for a blocking-program country. A kept ad is read before it starts (`sellerAdsReadFirst`: the
  default; `SELLER_ADS_REVIEW=off` starts it at its payment, and a checkout keeps what it told its seller): it is
  `waiting`, shown nowhere, on its place, screened each day, its days not begun, and the operator is mailed the two routes.
  `approve` starts it (`startsAt` and `endsAt` count from then; its answer says when the ad is not shown because its
  address failed the last check); `decline` (a reason of `SELLER_AD_DECLINE_REASONS`, an optional plain note) or
  `SELLER_AD_REVIEW_MAX_DAYS` (3) unread turns it away with its whole price owed back. Those two are the
  only ways a waiting ad's price is owed back: a card network's warning, a dispute and a screen's match send nothing by
  themselves. A warned ad (`warnedAt`) is never started, and we are mailed at once. A disputed one (`disputedAt`) is
  held off the board with its wait stopped, neither started nor declined; won, it waits to be read again with the time
  it had left; lost, it is turned away. One a list matched is never started and never refunded by the clock: at its
  wait's end it leaves the board (`heldAt`), its seller is mailed that the check goes on, and it waits for a person, who
  declines it (the whole price) or holds its payment (`/end` with breach: `blocked`, a `blocked-payment` sanctions event,
  nothing refunded; refused for a waiting ad no screen matched, and while its payment is disputed: the bank decides
  first, and a payment it returns is not held). The refund time's one exception, an ad a screen matched
  (`SELLER_AD_SCREEN_WAIT`), is said wherever that time is promised: the terms, the order page, the card page, the
  receipt and `/api/seller-ads`. While an ad waits to be read we are mailed at once and reminded after 24 and after 48 hours of its wait, one note each (`toldReadStage`), and each day while
  a matched one waits for a person, and `sellerAdReview` on the operator view of `/api/gateway-status` reads
  clear, pending or due, and overdue while one still waits for a person after its wait ended (a matched one, which
  the clock never turns away; `reviewWord`, clear again once it is decided and nothing waits). A mail its seller is owed for one of these changes (`owedMail`) is tried again by the minute
  job, at growing intervals, for `OWED_MAIL_DAYS` and always once after them (a server that was down loses none), one server per try, and only while it still says what is true of
  its ad (`mailFits`): one whose ad has since ended or been turned away is dropped unsent, and the mail that an ad
  runs waits while the ad is paused. A checkout an earlier release opened starts at its payment, as its
  card page said. An order is paid under the terms served when its checkout opens: `termsDate` is read again there,
  and the date of the terms the order was made under stays in `orderTermsDate` when the two differ. Before rolling back to a release without `waiting`, approve or decline every waiting ad: that release
  neither shows nor refunds one. `end` leaves the unused days owed back (the day in progress counts as
  unused) unless the reason is a breach. **No refund is sent by a job, a webhook, a decline or an end, by card or in
  USDC:** every path writes it as `approval` (`owes`), `refundsOwed` leads the operator's list, oldest first, with the
  amount, to whom and `since`, one mail a day in all lists every one owed or on its way (`owedMail`, the store's `owedMail.at`), `sellerAdReview` reads due (refund-pending while an approved one is not finished), and only
  `POST /__operator/seller-ads/refund-approve {"id", "live": true}` sends it (`approveRefund`; without `live` it shows what
  is owed). We name 2 business days for sending the refund of an ad declined or not read in time (the order page, the terms, its mail, the private page, with
  `SELLER_AD_SEND_EXCEPT` beside it each time) and the terms name 5 for an ad we ended and for a payment turned away when it arrives (`TURNED_AWAY_WHY`: no place, another billing country, another ad of the seller running, sales off, an expired order, another amount; counted from the refund's own `at`, said in its mail and on the private page; never `region`, `wallet` or `second_payment`, which have no time); when the money arrives is never promised: `refundSendBy` is that moment, in business days
  (`src/business-days.js`: Monday to Friday less the US federal holidays, the one count for the page, the mails and the list), from the end of an unread ad's wait however late the job ran, on the
  row as `sendBy` and first in the daily mail, the first due first, marked OVERDUE once it has passed. The first debt is mailed at once, one owed inside the day of a mail is in the next,
  and one server sends it (`owedMail.noting`). The owner approves from a phone (`src/seller-ad-refund-click.js`): each refund that waits has a random 12-character code in that mail
  (`code` on its row, with what the mail said, `said`), pasted alone into the public, dispatch-only `seller-ad-refund.yml`. Its first job asks `POST /__operator/seller-ads/refund-check`
  (true or false, sends nothing), its second, behind the `refund-approval` environment, `/refund-send`. A code stands only while `said` is still true (compared field by field: a jsonb column gives the fields back in another order) and the refund waits; it is checked again
  inside the write before the send. Never print or answer an ad, a seller, an amount or the code there: why a code sent nothing is mailed (`tellCode`). `refundClick` on the operator's
  list and a boot line say when its two tokens are not set up. A refund
  that Stripe shows succeeded leaves its seller one mail (`refunded`, kept as `owedMail` on the refund's own row, so the mail of a decline
  is never overwritten): the amount and the card, or the wallet that paid and its network, never the address. A dispute on a payment still owed a refund holds that row
  (`disputedAt`): won, it is owed again; lost, the disputed amount comes off it (`byBank` when that is all of it). What is owed is counted per payment, from the start each time (`src/seller-ad-owed.js`, `books` on the ad;
  the rows of `refunds` are written from it): what we came to owe, less every refund that stands at Stripe (each id once, whichever row or dispute it came from; a failed one counts for nothing), less what closed disputes
  are known to have taken, less what a person recorded that neither shows. Never settle one row by itself, and never guess: a dispute closed as `prevented` with no withdrawal and a `case_type` other than `block`, or an amount
  not known, makes the row `bankUnread` (listed with the reason, never approvable) while anything is left, and a person records the TOTAL that went back, refunds approved here not counted
  (`POST /__operator/seller-ads/refund-returned {"id", "returnedUsd"}`; sends nothing, records only with `"live": true`, never more than is owed, and a later one replaces it, also after a send). The payment's refunds are
  read before that is written; unread, nothing is recorded. A refund the record did not know is taken for the recorded money only when it is the only one, is exactly that amount and both together would be more than the buyer paid; otherwise, or when one
  failed that could be it, the person is asked again. A charge that Stripe marks `disputed` while no dispute of it is in the book asks the person too (`unheard`): its
  approval is held until its events come or the total is recorded. More back than was owed after a send of ours is said once in the daily mail (`over`), and so is a debt that a person's record cleared (`cleared`, dropped once anything is owed on that payment again). "Refund sent" is mailed only while nothing is owed on the payment, never for
  a refund of nothing, and never for one that can be the bank's own (`byBank`, `unsure`). The mail of an end names what the row it wrote owes, never the price or the unused days alone (`written`): the payment's refunds are read just before (`readBack`), so one made by hand whose event has not arrived is off it; unread, the ad ends or is declined all the same and the mail names no amount as owed (`unseen`). An ad we ended under a dispute has that mail once the bank has decided, also when the bank took all of it (`byBank`). An ad a lost dispute ends owes what is left of its unused days (its price, if it never ran). A row an earlier release left due, failed
  or booked waits for the same approval (`fromEarlier`). An unpaid checkout holds a
  place only inside `mayHold` (shared hosting suffixes, one client address, one seller's day); past it the checkout opens
  without a hold, nobody is refused. A dispute pauses the ad, frees its place and is never refunded beside (an ad the
  operator ends meanwhile is owed its refund once the dispute is won); a pause of ours comes back after a won one. Orders are
  taken from `SELLER_AD_COUNTRIES`: every country but those `src/ad-countries.js` closes, each with its source (a duty to
  register from the first business sale; tax rules not confirmed yet; an embargo; the card processor; our own choice), and
  the occupied regions of Ukraine, seen only in the order's own word, a billing address (`sanctionedRegionOfAddress`) or the
  connection, and but any the server's own sanctions list refuses. Move a country
  only after reading its tax authority again (`AD_COUNTRIES_READ`). Where the law looks at it (`adTaxNumber`) the order
  carries the business's tax number (`vatId`, sent as `taxNumber`); in the EU and UK a business without one gives
  `regNumber` instead. The number holds no payment up: the person who reads the ad looks it up, only an approval
  sent with `numberChecked` records that (`vatVerifiedAt`), an ad of a country whose rule has no `or` cannot start without
  it, any other starts unverified, and a wrong one is declined with reason `business` and a full refund. With `SELLER_ADS_REVIEW=off`,
  or for a draft of a country no longer sold, a person checks it before payment (`numberFirst`, `/vat-verified`). An EU
  number is read in the Commission's register at checkout, once the site is proven, only with `SELLER_AD_VAT_REGISTER=on`
  (`src/eu-vat-register.js`, `asksRegister`): one it calls invalid is put right before payment. /privacy and the order
  form name the register only while it is asked (`vatRegisterAsked`), and the /privacy date follows that switch
  (`src/legal-switch-days.js`). The register's terms were read on `EU_VAT_TERMS_READ`; whether our use fits them is the
  owner's decision, made before the switch is turned on. A seller ad is never a consumer sale in `src/vat-report.js`.
  A business abroad is a reverse-charge customer at Stripe, with no address of ours, so the billing country `claim`
  compares is the payer's. USDC is offered only when the proven place of the request is the order's own country
  (`usdcOfferedAt`); the tax
  number goes to Stripe on a reverse-charge customer. While any record is held, /privacy, the advertising terms and the
  private page stay with the switch off (`sellerAdTextsServed`); their date follows the switch (`src/legal-switch-days.js`),
  and the advertising terms' date also follows `SELLER_ADS_REVIEW`, whose two settings print different terms (`advertisingTermsDate`), and the day their own words were last written (`SELLER_AD_TERMS_ITEM_DATE`, which that page and an order's `termsDate` alone carry, pinned in `TERMS_ROWS` of `scripts/test-legal-dates.js`).
  A sanctions match from a proven site is a `seller-ad-match` event for review. The router, the index and the
  organic ranking never read the store. An advertiser's words are served only in `sellerProvided`. The pages that tell a
  seller the ad exists print one sentence, `sellerAdMention` / `sellerAdMentionText` (`src/seller-ads-copy.js`), only while
  `sellerAdPlaceForSale()` (sold here and a place is free); the Sell menu row reads `sellerAdsForSale()`. Operator:
  `GET /__operator/seller-ads` (the page, `src/operator-seller-ads.js`: approve and decline with a second button, owed refunds listed, no button sends one; linked from `/__operator`),
  `GET /__operator/seller-ads.json`, `POST /__operator/seller-ads/approve`, `/decline`, `/pause`, `/refund`, `/end` (breach only), `/vat-verified`, `/refund-approve`, `/invite`, `/invite-withdraw`, `/publish-stop` (a free ad's seller asked us by email to stop publishing its results: `publishStoppedAt`; publish nothing of an ad that carries it).
  **What an ad got:** the counts (`createAdCounts`) keep a total per ad and day, and beside it one per place shown
  (search, home, market, api, mcp, list: `?from=` on the ad's link) and, for an open, per kind of opener (`openerKind`, the traffic classifier's own
  lists). Never derive a total from the split: a count with no split reads `unknown`. No User-Agent, address or search is stored. The open rate is given
  from `OPEN_RATE_MIN_SHOWN` showings (`src/seller-ad-report.js`). An ad that ran its full time owes its seller one `report` mail (`owedMail`,
  `reportedAt` once sent), which waits up to `REPORT_WAIT_MS` for the shared counts and the boards; one ended early has its `ended` mail only.
  Payments at its address (`src/seller-ad-payments.js`, `payments` on the ad) are the Base and Solana boards' own 7-day counts, held at its
  start and at its end: no chain is read for an ad, and anything but two whole readings of one address is "not available".
  **On pages people read** (`src/market-ad.js`, `sendAdPage` in `src/server.js`): the homepage, /marketplace, /marketplace/tools and the
  chain pages (which ask `pageAd` by the chain's CAIP-2 name, matched to `check.networks`, never to the ad's words) are built and kept with no ad; one is put in as the page is sent. While any ad runs every answer from these addresses is `private, no-cache`, with an ad or
  without: the CDN keeps these pages, and a robot's copy would be served to readers in the ad's place. Never put an ad in a kept page. A page that shows no ad while one can be
  bought carries our own "Advertise here" box (`withHouseCard`): no Ad label, not counted. `sponsored=off` leaves either out and keeps the page's own caching. /sponsored lists every running ad; its opens are counted (`list`), its showings are not, and the open rate leaves both out. Only a browser's GET gets one; `?seller=` views and `/marketplace/seller/` never do.
  **An unpaid order gives way:** a newer proven order of the same `operatorKey` (`replaceUnpaid`), `cancel` and `edit` first expire the open
  Stripe session (`closeCheckout`): paid already, it is claimed and honored; not known closed, nothing changes (503). Never open a second card page
  before that. **The link** sends a browser to the order's `page` (same registrable domain, its own record on another host, read again each day), else to
  `/marketplace/seller/<host>` when we list it, else to the address; every other caller gets the address. **The word check** (`refusedKindIn`, `comparesIn`)
  refuses nothing while a person reads every ad (`sellerAdsReadFirst`): `adNotes` tells the seller before it pays, and the operator screen and mail. With
  SELLER_ADS_REVIEW=off, or for an ad nobody read, `adRefusal` still refuses. `approve` keeps `readOf` (`adWordsDigest`), and `adServed` shows those words as written, still marked
  `untrusted`; the daily check never judges them. `edit` of a running ad only writes `nextWords`: `/approve-words` and `/decline-words` need `of`, the digest of what was read. What our router would not buy is no refusal but personal data: `check.routerNote` tells the reader. The link of an ad that ran and ended answers 410 (`over`); an open is counted at most `OPENS_PER_HOUR` times an hour per address (`createOpenLimit`, a digest in
  memory under an hourly key; never store the address). **A check holds for the order it read:** `check.of` is `orderDigest` of every field in `AD_ORDER_FIELDS`
  (an order is built from those alone), compared in `checkout`, `redeem`, `claim` and `approve`. `claim` and `approve` screen the names and payees again: a match, an unread list or a changed order never starts unread. The reader's list (`SELLER_AD_REVIEW_LIST`) prints the terms' own kinds (`REFUSED_KINDS`). `decline` for `words` needs `words`, quoted from the ad.
  Suites: `scripts/test-seller-ads.js`, `scripts/test-seller-ads-serve.js`.
- **A free week for a seller ad:** `src/seller-ad-free.js`, off unless `SELLER_ADS_FREE_WEEKS=on` (`sellerAdsFreeWeeks`: ads
  sold and read first). `POST /__operator/seller-ads/invite {"days"?}` answers a code once (the store keeps its hash in
  `invites` of the ads' document; `/invite-withdraw {"id"}` takes back an unused one). The order sends `code` and
  `publishResults: true`, kept as `publishAgreed` (time and exact words). `checkout` runs every check, then `redeem` uses the
  code and takes the place in one store update, never more than `SELLER_AD_FREE_MAX` (5) in all and one per `operatorKey` and
  per business name; a used code stays used. A free ad we decline or do not read in time gives its week back in the update that turns it away
  (`free.givenBackAt`): it leaves the count of five and its business and site may be invited again. A redeemed ad carries `free` and no `pi`, `paidAt` or
  `paidCents`: `owes`, `written` and `unusedRefund` write nothing for it, it books no sale, and no text of it names a
  payment or a refund. Its row has `freePlacement` in place of `paidBy`, and its disclosure says the place was given free.
  An order with a code is never turned into a paid one. A release older than this one does not know `free`: switch ads to
  `closing` and let a free ad end before rolling back past it.
- **The ads' income line (operator only):** `/__operator/revenue-by-source` and its JSON count seller ads (slug `seller-ad`, card and USDC) as
  the source `seller-ads`; `src/seller-ad-income.js` puts refunds sent, bank takebacks, net and free weeks beside it, never in the total.
- **The audience figures on `/sell/ads` and in `GET /api/seller-ads`:** `src/ad-audience.js`, read hourly in the background
  over 30 whole UTC days, never on a request. Paid calls and distinct wallets come from the sales ledger
  (`outsideAudienceAsync`: no internal row, no card-page sale); tool searches from the `tool-search` daily counter
  (`src/stats.js`), counted only while ads are shown, never for our own traffic, a named crawler or checker, or past 60 an
  hour from one address. Page views come first: the browser's `$pageview` events counted at the `/e/` relay after it
  answers (`src/page-views.js`, the `page-view` daily counter, a number a day). While the dated
  `AD_PAGE_VIEWS` figure is valid (to the 35th day after its last) it is shown with its dates, until the count holds 30 whole
  days; without it the count shows from 7 whole days. A figure whose records do not cover the window, or that was not read, is absent.
- **USDC for a seller ad:** `src/seller-ads-usdc.js`, off unless `SELLER_ADS_USDC=on` beside `SELLER_ADS=on` with ads read
  first (`sellerAdsUsdc`). The ad's one Stripe checkout then allows `card` and `crypto` when the order states the US, the CDN
  places the request in a US state (`saleLocationOf`), that state is not withheld (`CRYPTO_WITHHELD_REGIONS`) and no earlier
  ad of the seller was billed in one; anything unproven is the card alone, and nobody is refused. An open checkout that
  offers USDC is closed at Stripe before a caller it would not be offered to gets another. Stripe refusing the method, or opening the
  session without it (`payment_method_types` of the created session has no `crypto`), opens the card alone, and `payWith`
  in the checkout's answer says which it is. `claim` reads the charge (`readPayment`) only for a session that offered USDC, and decides nothing while
  it cannot. An ad paid in USDC (`paidWith: "usdc"`) always waits to be read, the note to us states the order's country, the
  state the checkout was opened from (`usdcFrom`) and the billing country the payment names, and `approve` screens the
  paying wallet again. A checkout completed unpaid keeps the order closed (`payingUntil`, a day at most) until
  `async_payment_succeeded` claims it or `async_payment_failed` (`onPaymentSessionFailed`) opens it again. A refund of a
  USDC payment waits for the same approval as a card's, is listed with the paying wallet (read from Stripe, never kept) and
  is sent only after that wallet's screen. What follows holds for both. A failed send, or a refund Stripe later fails, waits for a new
  approval. `reconcile` settles every such row from Stripe's list of the payment's refunds, read at the event, the approval or
  the minute job, never from an event's amount: a row is done only on `succeeded`, stays in `refundsOwed` while pending, and
  returns to `approval` when the refund it rests on failed, one made by hand in the dashboard included (`handIds`), or to
  `pending` when a dashboard refund that has not succeeded covers it. `approveRefund` writes the send's idempotency key on the
  row (`send`) before the request, and every server repeats that request until its outcome is known: a refund, or Stripe's own
  400, 402 or 404. A timeout, a lost connection, a 409, a 429 or a 5xx keeps the key and answers `unconfirmed`; the minute job
  reads such a row for a day. Stripe keeps a key 24 hours at least: from `SEND_KEY_MS` a new key is used only when the
  payment's refunds, read `SEND_QUIET_MS` or more after the last try, show none of ours. A billing
  address where USDC is withheld is kept on a refused payment too (`billedWithheld`). The terms, /privacy and
  their date follow the switch and `SELLER_AD_USDC_DATE`, and stay while a USDC order is on record. Before rolling back to a
  release without this, settle every row in `refundsOwed` and approve or decline every waiting USDC ad.
  Suite: `scripts/test-seller-ads-usdc.js`.
- **A seller ad's payment that did not go through:** `paymentTry` and `checkoutExpired` (`src/seller-ads.js`), from the signed
  events `payment_intent.payment_failed` (one per attempt: it counts), `charge.failed` (it only names the attempt: `blocked`
  when the outcome's type says the processor's check stopped it, else `declined`; the two arrive in either order, inside
  `PAY_TRY_SAME_MS`) and `checkout.session.expired` (only one that ended at its own time: a page we closed ends earlier and is
  no failed payment; an attempt made on that page stays as it was named). The webhook hands the ads the order's id, one
  coarse word and times, never an error, a code, a card or a name, and the draft keeps `payTry: { outcome, at, n }` and
  nothing else, dropped when the order is paid. **It refuses, ends and closes nothing:** an ad is never turned away by a
  failed payment, and a draft can always be paid again (a fresh card page for the same order; `seller-ads-open` bounds
  them per order, 6 a minute and 40 an hour, and only asks for a wait). The seller reads `payment` in
  `/api/seller-ads/status` and on the private page (`sellerAdPaymentNote`, `src/seller-ads-copy.js`): that it did not go
  through, that no money was taken, how to try again, and USDC as the other way only while `sellerAdsUsdc`. That note is
  shown only when `status` has just read the order's last card page as unpaid (a failed read shows the plain state), and
  never while a later payment on it is still being confirmed (`confirmingStill`, which outlasts `payingUntil`); such an
  order is off the operator's list and count too. /privacy says what is kept (`PRIVACY_PAY_TRY`), under a date
  that /privacy alone carries (`SELLER_AD_PRIVACY_ITEM_DATE`, pinned in `ITEM_ROWS` of `scripts/test-legal-dates.js`): a change
  to the /privacy ads item moves that date and never the shared ad text dates, which date the advertising terms and an order.
  **One card page at a time, also when the processor cannot be read:** before `checkout` opens another page, the order's
  last one, unless it is known failed (`failedSession`) or expired (`closedSession`: our own close, the processor's
  expired event, or a read), is read at the processor (`settleLastPage`): paid, it is claimed; open, it is expired there
  first; unreadable, nothing opens and the seller reads `SELLER_AD_CANT_CHECK` (503), which says nothing of a charge. A
  second payment that lands all the same is owed back as `second_payment` on the order's refunds, by approval as ever.
  The webhook refuses a signed event of the other mode than `STRIPE_SECRET_KEY`'s (`livemode`) and one that names an
  `account` (400, counted as rejected). One sentence
  serves a declined card and a blocked payment: never tell a seller which it was or why (a reason helps a fraudster
  tune). The operator reads the word, the time and the attempts on the draft in `/__operator/seller-ads.json`, the list
  and the 3-day count in `failedPaymentDrafts` there, the same section on `/__operator/seller-ads`, and the count as
  `sellerAdReview.failedPaymentDrafts` on the operator view of `/api/gateway-status` (a number beside the word: it pages
  nobody). Suite: `scripts/test-seller-ads-failed-payment.js`.
- **Sale source:** `src/sale-source.js`: a card checkout request carries the page's `utm_source`;
  only a name in `KNOWN_SALE_SOURCES` is kept, in the checkout session's metadata and in the sale's
  `source` column (file and database), and anything else is dropped at every step.
  `/__operator/sales.json` counts card sales by source (`cardBySource`); no public reader selects
  the column and nothing is written to browser storage (`/privacy` states what is kept). Suite:
  `scripts/test-sale-source.js`.
- **Rails dropped at boot, re-read:** the boot guard offers only networks a facilitator's
  `/supported` read confirms (`src/boot-supported-read.js`): up to three tries (6 s each, at 0,
  8 and 22 s; tries 2 and 3 are new requests, and any request still out counts; a third only
  after a try of ours timed out, so two error answers keep today's two tries), every boot read
  at once (the guard, Arc's read, which is the guard's own read of the Circle client, and the
  Gateway batched read), inside a bound no longer than the boot held before for that
  configuration: 14 s plus 8 s each for Arc and the batched option (so a deployment with neither
  gets two tries at boot and the re-read below is the third). `X402_SUPPORTED_TRY_MS` and
  `X402_SUPPORTED_BOOT_MS` override the try and the bound (tests). `/api/rails` gives each
  dropped rail a `reasonWord`: `probe-timeout` (our read got no answer within our limit),
  `read-failed` (an error answer or a failed connection), `not-advertised` (answered without
  it), `config` (another guard); its `gatewayBatched` field (while `GATEWAY_NANOPAYMENTS=on`)
  carries `status` offered / partial / dropped and each dropped network with its word (also
  `not-in-offer`), which the heartbeat's rail check counts beside `degraded`. A network dropped
  while a read had FAILED (error or timeout) is read again in the background (`src/rail-recheck.js`): the facilitators whose read
  failed, one read each per tick, first after `X402_RAIL_RECHECK_MS` (default 30000; `off`
  disables), doubling to `X402_RAIL_RECHECK_MAX_MS` (default 600000). When one lists the network,
  `restoreRail` (`src/payments.js`) writes, in one synchronous turn, the scheme registration, the
  resource server's two lookup entries for that network, the offered list and every route's
  `accepts` (the vendor reads `accepts` per request), asks the vendor's route check, and rolls the
  offer back if it objects; `initialize()` is never called again (it clears its maps before
  awaiting facilitators). `/api/rails`, `/.well-known/x402`, `/api/pricing`, the cached
  `/openapi.json` and the nav follow (`onRailRestored`). A facilitator leaves the list as soon as
  it answers, so a network it does not list stays dropped, and one dropped while every
  facilitator answered is never re-read by this loop. Left for the next restart: Arc (fails closed on Circle's
  own read; its contract-wallet gate is registered only with Arc in the boot offer) and, on a
  restored network, the `upto` and Gateway batched accepts (`scripts/test-rail-restore.js`).
- **Rail watch (the offer follows the facilitators):** `src/rail-watch.js` reads every routing
  facilitator's `/supported` once a round (`X402_RAIL_WATCH_MS`, default 600000; `off` disables),
  each read under 6 s, a failed one's next read twice as far off up to six rounds, never more than
  `X402_RAIL_WATCH_MAX_READS_PER_HOUR` (default 6) reads of one facilitator in an hour. A CONFIGURED
  network (the boot's `configuredRails`; a retired or unlisted one never) that is not offered and that
  an answering facilitator lists `exact` on goes through `restoreRail` (the re-read's restore; with
  `listers`, a lookup entry left from a facilitator that no longer lists it is replaced; Arc only when it
  was in the boot offer). An offered network that no answering facilitator lists for 2 rounds in a row
  (`not-advertised`), or that cannot be confirmed for 3 rounds because the facilitators that listed it do
  not answer (`read-failed`), goes through `dropRail`: the offered list and every route's `accepts` in one
  turn (so the 402, its Bazaar listing, `/.well-known/x402`, `/api/pricing`, `/openapi.json` and the nav,
  through `onRailRestored`, read the same set), never the last offered network and never one whose
  removal would leave a route with no accept; the scheme and lookup entries stay. A round in which no
  facilitator answers changes nothing (the boot guard's fail-open rule). `railWatch` on
  `/api/gateway-status`: ok, dropped, unread, off; the status Worker and `heartbeat.yml` page on
  `dropped` ("Scheduled check needs review: payment-rail-watch") and close on ok or off
  (`scripts/test-rail-watch.js`).
- **First init after boot** (`src/payments.js`, before `createGuardedInit`): a facilitator whose boot
  `/supported` read got no answer is passed over in the first init attempt only if it cannot win an
  offered (network, scheme) pair. Its read is put back after the attempt and the rail re-read restores
  its rails. The facilitator first on an offered pair (CDP on Base) is still waited for
  (`scripts/test-first-402-latency.js`).
- **Facilitators:** boot guard in `src/payments.js` and `src/x402-boot-init.js`; diagnostics in
  `src/facilitator-diagnostics.js`; Stellar confirm in `src/stellar-confirm.js`; Tempo
  chain-truth confirm in `src/tempo-confirm.js`. Arc (`eip155:5042`) settles through Circle's
  facilitator only (`src/circle-facilitator.js`): `CIRCLE_FACILITATOR_API_KEY` is the switch,
  the client is Arc-only, reduces every upstream error to a status and a reason code, and Arc
  fails closed on Circle's own `/supported` (`scripts/test-arc-rail.js`).
  `CIRCLE_FACILITATOR_EVM_FALLBACK` is off by default; with `=on`, the Arc key and
  `PAYMENT_SETTLE_FALLBACK=true`, the issuer's facilitator is the last settle fallback on Base
  and Polygon, only for networks its `/supported` lists (re-read every
  `CIRCLE_EVM_SUPPORTED_REFRESH_MS`, default 10 minutes; a failed read tries none) (`src/circle-facilitator.js`,
  `src/circle-supported.js`; `scripts/test-circle-evm-fallback.js`).
  `ROBINHOOD_FACILITATOR_URL` is an ordered list: at boot (more than one listed, not offline) each
  `/supported` is read at once and the first in list order that confirms exact on `eip155:4663`
  settles (`firstConfirmedFacilitator`, logged when it is not the first; none confirms = the first,
  as before); the rest are Robinhood's settle fallback (never routing facilitators), reached after
  a pre-broadcast refusal or, on `eip155:4663` only, a reverted `transferWithAuthorization` or a node refusal
  before sending with no transaction (a failed gas estimate that did not revert, "nonce too high": `isNothingSentNodeRefusal`, Ink too; an estimate that reverted or names a used or canceled authorization or nonce is never nothing-sent and is read on chain)
  (`isRetryableSettleRefusal`) or a listed facilitator's graceful HTTP 200 `success:false` with no
  transaction and a reason that is not a verdict about the buyer (`isListedPassOnRefusal`,
  `markGracefulRefusals`; verdicts as codes or prose in `src/settle-verdict.js`): that one goes to
  the next LISTED facilitator only, and when none settles it, it is read on chain like an ambiguous
  failure before our relayer may submit. A buyer verdict (signature, buyer balance, expired; a code,
  or words on a graceful answer) is retried nowhere and not read on chain; a used nonce or
  authorization (code or words) goes to no other settler but is read on chain, since the
  facilitator's own earlier submission may have used it; an HTTP error with the same words keeps
  the ambiguous path (`scripts/test-rh-boot-primary.js`, `scripts/test-rh-prose-refusal.js`,
  `scripts/test-rh-outage.js`).
  `INK_FACILITATOR_URL` (Ink, `eip155:57073`, native Circle USDC `0x2D27...AEEd`, domain
  "USDC" v2 in `TIER1_USDC`) is the same ordered list with the same boot choice
  (`chooseListedPrimary`), listed fallbacks (`wireListedFallbacks`) and pass-on rules
  (`REVERT_RETRY_NETWORKS` holds both chains), but no gas order and no outage read: an
  ambiguous or passed-on Ink failure that no listed facilitator settles stops as a 402 (the
  pending-settle read still applies; `EVM_RPC_57073` overrides the RPC, whose receipts are
  read at the sequencer's head). Its fallback override is the listed ones only (no
  PayAI/Solvador). The chosen client routes Ink only and every other routing client has
  Ink removed from its `/supported` (`exclusiveNetworkOwners`), so the operator's order is
  the only one. Unset, `enabledNetworks` leaves `ink` unconfigured (warned once). Ink is in
  RAILS (graduated after its first live settle). A new rail can start in `GATED_RAILS`
  (`src/rails.js`) with its read-config in `GATED_EVM` (`src/revenue-live.js`); graduating it
  after a live settle moves both entries, and every typed chain list and count follows
  (`scripts/test-chain-list-copy.js`). `INK_RELAYER_KEY` (key present = on; its own wallet: a key
  equal to `ROBINHOOD_RELAYER_KEY` or malformed leaves it off with a warning, `inkRelayerKeySafe`)
  adds our own relayer (`src/robinhood-relayer.js`, `OWN_RELAYER_NETWORKS`) as Ink's LAST settle
  fallback, after every confirmed listed one: reached only by a refusal that moved nothing (a
  pre-broadcast refusal, a reverted transfer, an `isNothingSentNodeRefusal` answer), never by an
  ambiguous answer, a passed-on refusal, a buyer verdict, a used authorization or a compliance
  refusal; our Ink sales only (Ink USDC, `transferWithAuthorization`, treasury fixed), its own lease
  (`ink-relayer-<address>`), caps (`INK_RELAYER_MAX_GWEI`, `INK_RELAYER_GAS_CAP`,
  `INK_RELAYER_RECEIPT_MS`, `INK_RELAYER_LOCK_WAIT_MS`) and minimum, the payer screen; its signer
  joins Ink's gas check (a low row pages `facilitatorFunds`; a dry listed row is
  `coveredByOwnRelayer` only while the Ink minimum covers the lowest price sold there), and the
  settlement-gas row compares gas to that minimum (`scripts/test-ink-relayer.js`). No price floor
  by default; `NETWORK_PRICE_FLOORS` sets one and /api/pricing
  `minPriceUsdByNetwork` publishes any offered chain's floor (`scripts/test-ink-rail.js`,
  `scripts/test-ink-graduation.js`).
  `src/facilitator-gas.js` reads each listed facilitator's settlement signers (from
  `/supported`) for gas runway every 10 minutes under a lease, one check per listed-facilitator
  rail whose readings replace only that network's rows (`scripts/test-settle-fallback.js`,
  `scripts/test-tool-failure-monitor.js`). An EVM row (and the price-floor row) reads low past
  its threshold and ok again only once back past it by `FACILITATOR_GAS_CLEAR_MARGIN` (default
  0.2 of it), since the gas price moves the runway (`runwayStatus`); a signer that
  read ok reads low only after 30 minutes under it (`LOW_HOLD_MS`), or at once under half of it. On Solana it reads each listed facilitator's fee
  payers' SOL balance and counts the runway in settlements: the balance less a plain account's
  rent-exempt reserve, divided by `FACILITATOR_SVM_LAMPORTS_PER_SETTLEMENT` (default 20000:
  two 5,000-lamport signatures and a 10,000-lamport priority allowance). A row reads low under
  `FACILITATOR_SVM_GAS_MIN_SETTLEMENTS` (default 500) and empty under
  `FACILITATOR_SVM_GAS_EMPTY_SETTLEMENTS` (default 1); `/api/gateway-status` carries the worst row
  of the facilitators that take a share of Solana quotes as `solanaFeePayer` (ok, low, empty,
  unknown, or off with no Solana row), one word with balances, runways and shares on the
  operator view only. Low and empty page through `facilitatorFunds=low`; a standby facilitator
  (share 0) is reported but never pages (`scripts/test-facilitator-gas-svm.js`,
  `scripts/test-tool-failure-monitor.js`).
  There is no extra Solana settle fallback by design: a
  Solana payment names the quoted facilitator's fee payer, and any other facilitator refuses it.
  An own Solana settler cannot be a fallback for the same reason (the fee payer is a required
  signer of the message the buyer signed); it could only take a share of quotes that name its own
  fee payer, which changes the 402 and is not built.
  `SOLANA_FACILITATOR_URL` (ordered list; unset = unchanged) adds a second Solana mainnet
  facilitator that is never a routing client (`src/svm-facilitator-split.js`): it names
  `SOLANA_FACILITATOR_SHARE` percent (default 50) of Solana quotes, chosen by a hash of client
  address, method and URL (a re-read is the same quote), while its /supported lists exact with a
  valid base58 fee payer that the boot-order facilitator does not also name (read at boot and
  every `SOLANA_FACILITATOR_RECHECK_MS`, default 10 min). A paid request is routed by the fee
  payer its transaction's first account names, never by the share: a listed signer to the listed
  facilitator, the boot-order one's to it, any other refused before verify
  (`fee_payer_not_offered`; the 402 body names that reason and its sentence through `BEFORE_VERIFY_ABORTS`
  in `src/verify-hint.js`, a named list of our beforeVerify refusals, since the vendor drops a hook's message).
  An operator-tagged request (`src/settle-preference.js`) whose transaction names a signer of the honored
  scope's facilitator (`honoredSvmFeePayers`) is left to that facilitator, which its own 402 quoted; an
  untagged one naming the same signer is refused as before, and the share and the lists are unchanged.
  With it set, Solana has no settle fallback (`[]` override)
  (`scripts/test-svm-facilitator-split.js`). A refusal before broadcast (a verify refusal that is
  not about funding, or a settle refusal `isPreBroadcastSettleRejection` admits) notes the request
  identity for `REQUOTE_TTL_MS` (10 min): the 402 carries `requote: true` and
  `SVM_REQUOTE_SENTENCE` (`extendHint`, `src/verify-hint.js`), and that identity's next quotes
  name the other facilitator while it is usable, else the stable pick. A 5xx or timeout (it may
  have broadcast) notes nothing. Settle failures are labeled with the facilitator that handled
  them and the call's chain: CDP's label is `cdpLabelOf(network)` ("CDP (Solana)" on Solana),
  and `settle_failed` carries `facilitator` (`settleFacilitatorOf`).
  `FACILITATOR_PUBLIC_INDEX_CHAINS` (`robinhood`, `ink` and `solana` are the known values; unset = none;
  any other value renders nothing and warns at boot; a listed chain renders only while the
  final offer carries it, and one it leaves out is named in a boot warning,
  `publicIndexUnofferedWarnings`) renders the /privacy paragraph (every field the index
  publishes, its per-seller payer pages, permanence, where it is processed), scopes the no-sale
  line to that list, adds the /terms pointer, `payment.dataHandling.publicSettlementIndex` on
  `/.well-known/x402`, a clause on the listed chains' llms.txt lines and a row on their chain
  pages; each chain names the facilitator it settles through first, from its own list (one
  shared host is named once, different hosts each with their chain).
  `FACILITATOR_PUBLIC_INDEX_NAME` (display name, escaped), `FACILITATOR_PUBLIC_INDEX_POLICY_URL`
  (linked only as a parsed https URL) and `FACILITATOR_PUBLIC_INDEX_SINCE` (YYYY-MM-DD; /privacy
  and /terms print the later of their own date and it, once reached) are optional. The boot warns
  when a listed chain's facilitator list (`ROBINHOOD_FACILITATOR_URL`, `INK_FACILITATOR_URL`, `SOLANA_FACILITATOR_URL`) has no parsable first host, and for an
  invalid URL or date (`publicIndexBootWarnings`); there is no status word for it
  (`src/facilitator-public-index.js`, `scripts/test-public-index-copy.js`). `ROBINHOOD_RELAYER_KEY` (key present = on) adds our own
  settler after the listed ones (`src/robinhood-relayer.js`): our 4663 sales only (token, call and
  treasury fixed, amount at least `ROBINHOOD_RELAYER_MIN_PRICE_USD`), the package's exact EVM facilitator verify and settle, one submission per
  relayer key across replicas under a lease with the nonce read under it, fee and gas caps, a
  balance check before signing, and a hash for any send that may have reached the node so a
  missing receipt stops the chain; its signer joins the gas check (`scripts/test-own-relayer.js`).
  While every fresh gas reading of the first listed facilitator's signer is under
  `ROBINHOOD_SKIP_DRY_BELOW_SETTLEMENTS` (default 50) settlements, our relayer settles first
  (`src/robinhood-order.js`; facilitatorFunds leaves that covered row out, `coveredByOwnRelayer`, only while
  `ROBINHOOD_RELAYER_MIN_PRICE_USD` is at or under the lowest price sold on the chain, the catalog's least fixed price
  raised to the chain's floor: `ownRelayerCoversLowestPrice`; otherwise the dry row pages low). The order's start
  (`since`) is a state-database document (`robinhood-order:eip155:4663`), so a deploy or another
  replica keeps the clock; `robinhoodSettler` on `/api/gateway-status` reads `relayer` once our
  relayer has been first without a break for longer than `ROBINHOOD_RELAYER_FIRST_ALERT_HOURS`
  (default 6; 0 or `off` reads `off`), `ok` otherwise, `off` without an order, and `unknown`
  before a fresh process's first update unless the stored clock (read at creation) already reads
  `relayer`. A facilitator-first decision taken on a reading stores `resetAt`; a relayer-first
  start before the latest reset restarts at it, so a lagging replica cannot revive an old clock.
  The heartbeat and the status Worker page on `relayer` under one issue that ok or off closes
  (`unknown` does neither); the operator view
  has the clock (`scripts/test-robinhood-settler.js`, `scripts/test-robinhood-settler-pg.js`).
  With it, an ambiguous listed-facilitator failure on 4663 (5xx, timeout, no verdict, no
  transaction) is read on chain (`src/robinhood-outage.js`): the authorization used with our
  transfer is served (claimed first), still unused after `ROBINHOOD_AMBIGUOUS_WAIT_MS` (the wait
  ends inside the authorization's settle deadline and the CDN answer window) goes to our relayer,
  which is skipped when the buyer left forgiven, the deadline leaves it no time, or a CDN
  window is shorter than its lock wait plus receipt wait. A read failure (an unreadable receipt
  included) is a 402 with the authorization booked in the late-settlement book, which never
  closes a used authorization as not landed (`scripts/test-rh-outage.js`).
- **BNB Chain (`eip155:56`, off unless `BNB_RAIL=on`; `src/bnb-rail.js`):** a gated rail whose dollar
  tokens have **18 decimals**. `BNB_PAYMENT_TOKENS` names the one token offered, `u` or
  `usd1`, with no default (read the issuer's terms first: those of `u` exclude U.S. persons). On, it
  joins any multi-chain offer, PayAI alone settles it (`exclusiveNetworkOwners`, no settle fallback) and
  it is offered only when PayAI's own `/supported` lists exact there. Exact only: never upto, channels or
  a Gateway batched accept. A regular accept: on every route that carries the multi-chain offer,
  never left off for a listing's room (until 2.29.15 it was, on most routes). With it a GET route
  that carries the Lightning entry announces 17 accepts and gives the Base channel up
  (`CAP_DROP_FIRST`), and the routes with the least header room leave the MPP session challenges
  out first (`SESSION_402_HEADER_BUDGET_BYTES`; `scripts/test-402-header-budget.js` boots with it
  on and holds every 402 to the same bound). A buyer package released before it knew the tokens
  gets 402s without it (`src/bnb-buyer-versions.js`). `/api/hash` carries the rail and the
  canary and the heartbeat read it there. Base units become dollars by network through
  `src/rail-decimals.js` (or a read-config's `decimals`), never a typed 6. The scheduled checks follow the
  repo variable `BNB_RAIL`. It is `counted` (owner decision, 2026-12-25): static text states it through
  `hostedRails()` (12 networks, `scripts/test-chain-list-copy.js`), served copy counts it only while it is
  offered, and no text says a payment has settled on it. Graduating it after a settled payment is the Ink
  step: move the `GATED_RAILS` entry into `RAILS` (`scripts/test-bnb-rail.js`).
- **CASHCAT parity and hardening (Robinhood Chain, off unless `ROBINHOOD_CASHCAT_ACCEPT=on`):** a
  CASHCAT payment gets what a USDG one gets there: the payer screen before our relayer reads or
  sends, the in-flight cover judged on the lower of the payer's CASHCAT balance and its Permit2
  allowance (`PERMIT2_ONLY_ASSETS`, `src/non-dollar-assets.js`), the nonce identity for a resend,
  signed receipts that name the token (`asset`, only for a token whose units are not dollars), and
  a status word, `cashcatQuote` (off, refused, ok, unknown, stale after `CASHCAT_STALE_MS`, paused while
  the gas breaker holds for everyone), that the heartbeat and the status Worker page on (stale, refused,
  paused) under one fixed-text issue. **Gas floor:** a route priced under `ROBINHOOD_CASHCAT_MIN_PRICE_USD`
  (`src/network-floors.js`, its own default, never the USDG relayer minimum) carries no CASHCAT accept
  (it keeps USDG); `/api/pricing` names it as `minPriceUsd` beside the token; a route priced per request
  carries none on a 402 whose price is under it (`cashcatOptionsPayable`, never an unpayable amount); our relayer refuses a Permit2 settle under the floor in CASHCAT units at the
  current quote less the band (`cashcatSettleFloorUnits`; no quote: refused), nothing sent.
  **Gas breaker** (`src/cashcat-gas-breaker.js`): gas a mined receipt shows our relayer spent on a
  CASHCAT settle that did not sell (a revert, or no Transfer to the treasury) is booked per payer and in
  all over `CASHCAT_GAS_WINDOW_MS` (one key per transaction merged into the state database document
  `CASHCAT_GAS_DOCUMENT`, read back every `CASHCAT_GAS_REFRESH_MS`, so every replica sees it); at
  `CASHCAT_GAS_PAYER_MAX_WEI` the CASHCAT option is dropped from that payer's builds (the payer the
  payment header names), at `CASHCAT_GAS_GLOBAL_MAX_WEI` from every build, until the window moves past
  the spend; USDG and every other accept stay and nothing is refused; each pause is logged. The
  quote reads three PINNED pools (`CASHCAT_POOLS`, confirmed by the factory at each discovery; a
  pool made later is never read) and checks the token's PINNED runtime code
  (`CASHCAT_TOKEN_CODE_HASH`) at boot and at each discovery: other code withdraws the quote at once,
  USDG unchanged. Our relayer's verify checks a Permit2 payload's token, amount, spender,
  recipient, network and window with no chain read before the package's verify. `/status` shows
  the canary's `rail_robinhood-cashcat` row only while the accept is on (`railComponentsNow`).
  Liquidity moving to another pool, or a token redeploy, is a code change to the pins (`scripts/test-cashcat-parity.js`,
  `scripts/test-cashcat-accept.js`).
  An EVM exact settle failure (not 4663, Arc, Tempo or Gateway batched) whose answers named a
  pending tx is read on chain first (`src/pending-settle.js`): every pending answer's tx is noted
  on the payment (the library's one retry can name another), and a receipt within
  `PENDING_SETTLE_RECEIPT_WAIT_MS` (default 12000, also inside the CDN window and validBefore)
  that is status 1, uses this authorization and moves the price from the payer to our payTo, not
  a recorded sale, is claimed and served (its pending 5xx answers leave the upstream count in
  their own lane); anything else, or a buyer gone, keeps the 402 and books every noted tx, each
  pinned to the authorization's nonce so only one can be owed. At most
  `PENDING_SETTLE_MAX_INFLIGHT` (default 8) reads run per process; past it, or after an RPC 429
  or rate-limit error, the read ends. Outcomes by network and facilitator are on
  `/__operator/tool-failures.json` (`pendingSettles`; `scripts/test-pending-settle.js`).
- **A compliance refusal is final** (`src/settle-compliance.js`): a settle refusal that names no
  transaction and whose reason or message matches `COMPLIANCE_REFUSAL_PATTERNS` (sanctions,
  OFAC/SDN, a block or deny list, a blocked, flagged, restricted or frozen account, compliance,
  AML, KYT, high risk) ends the settle in the failure hook before anything else (`complianceStop`:
  no fallback, no outage read, no relayer, no Solana requote, nothing booked), in every fallback
  step, in the demotion and slow-primary alternates and in the Stellar fallback;
  `isRetryableSettleRefusal` and `isListedPassOnRefusal` read it false. The receipt is
  `settle_compliance_refused` with no transaction; the 402 is reason `settlement-compliance-refused`,
  `charged: false`, retry `do-not-retry` (`src/payment-reject.js complianceSettleRefusal`). Our own
  settlers screen the payer first (`src/own-settler-screen.js`, the OFAC list the payer screens
  read): the Robinhood and Ink relayers and the Stellar settle client refuse a listed payer with nothing sent
  (`own_settler_sanctions_screen`); with no list loaded they submit and count it unscreened. Counts,
  never an address: `settleCompliance` in the operator view of `/api/gateway-status`
  (`scripts/test-settle-compliance.js`).
- **A settle chain a FALLBACK ends unconfirmed** (`markUnconfirmedStop`, src/payments.js): the chain
  was opened by a refusal made before sending (a billing refusal, a 402, a revert, a passed-on
  refusal) and a fallback then answers something that does not prove nothing was sent: an HTTP error
  other than a 402, a time limit, a reset, an unreadable answer (`isUnreadableSettleAnswer`, never
  pre-broadcast whatever its excerpt says), a failure naming a transaction, a graceful failed answer
  that is not a decided verdict on the buyer's payment (`isDecidedSettleVerdict`: a verdict code or
  words with no transaction, never a used authorization; an HTTP 4xx other than 408 and 429 whose
  parsed body is such a verdict, `isDecidedHttpSettleVerdict`, reads the same), or a fallback's
  passed-on refusal no read settled. Not our own relayer's `nothingSent` refusal. The earlier refusal no longer describes the
  payment: a named transaction is noted, otherwise an EIP-3009 authorization is booked by its nonce in
  the late-settlement book under its signed `from` only (`lateAuthOf`: a payload carrying a
  `permit2Authorization` books nothing, since an `authorization` block beside it is never verified)
  (`unconfirmed: true`; Permit2 and non-EVM with no transaction have nothing
  to book and their answer promises no record); the claim stays held. The 402 is restated at send
  time (`unconfirmedSettleRefusal`): `settlement-unconfirmed`, `retry` watch-transaction (a named
  transaction, with `refundStatusUrl`) or check-wallet, `authorizationValidBefore`, "Do not sign a new
  authorization", the owed sentence only when `ctx.__a402LateBooked`, no offer (no-store, as
  every 402: src/paid-no-store.js); the receipt's errorReason becomes `settlement_unconfirmed` (NOT_BUYER_CODE in
  src/settle-fault.js: never counted against the wallet), and the facilitator's raw words kept for the
  breaker (`RAW_SETTLE_RECEIPT`) are put back after the restated header passes the guard. One EVM
  payer holds at most `LATE_SETTLE_UNCONFIRMED_PER_PAYER_MAX` (default 25) open unconfirmed entries
  per network; past it the booking waits in the book's journal (drained once the payer is under the
  bound; the `lateSettlements` word reads unresolved meanwhile) with an error line each, never
  dropped. **The same payment sent again** is answered from the idempotency store before the paywall
  (src/idempotency.js: keyed on the payment's identity, any route or body: an EVM payment's network,
  signed payer and nonce, any other rail the replay guard's identity; stored with a digest of the
  payer's signature, or of the signed transaction bytes, and replayed only to a header whose digest
  matches, so a header naming the identity with no or another signature takes the normal path and
  never replaces the stored answer; kept until validBefore plus a minute, at least a minute, at most
  30 days, a day when no validBefore is named): the same 402 and receipt with
  `X-Replayed-Answer: 1`, no verify, no handler, no settle, no breaker count. Nothing re-sends or
  re-takes the authorization (`scripts/test-settle-fallback-unconfirmed.js`). A primary's pending
  answer that the receipt read did not confirm (`explainPendingRefusal`) keeps its answer the same
  way. The replay relies on the idempotency store: a store that lost the entry (a flushed Redis, a
  lone container restarted on its own memory) sends the same payment down the normal path, where it
  is verified, run and settled at most once; its late-settlement booking stays open and the sales
  ledger (`wasServed`) closes it once the chain shows the authorization used by that settlement, so
  it is charged once and never also owed (section 7 of the same suite). **A transfer booked owed is
  never also served:** the late book's served check claims the transaction (`lateSettleHolder`,
  src/settlement-claims.js) before it books it owed; a settle that then answers success naming that
  transaction (the normal settle: afterSettle aborts, on any rail; a recovery: `recoveredTxHeldElsewhere`
  answers `OWED_ELSEWHERE`) ends failed with errorReason `settled_refund_owed` (not the buyer's fault,
  src/settle-fault.js), and the 402 is `settled-refund-owed` (`settledRefundOwedRefusal`: the transfer,
  `refundStatusUrl`, retry fresh-authorization, and no wording that says the x402 call cost nothing; it says the transfer is owed back, since that x402 payment
  was charged), kept for the same payment sent again like an unconfirmed answer (section 8). /terms
  states it (`owed-not-served`, src/refund-terms.js), /privacy keeps that answer with the unconfirmed
  ones, and the retry-verbs note (src/tool-error-fields.js, on the 402 description, /llms-full.txt and
  /agents.md), the client README and the wiki name the reason. Late-book keys fold case only on an
  EVM chain (`latePayerKey`, `txKeyOf`): a base58 or base32 address or id is kept exactly.
- **Per-network settle deadlines** (`src/settle-deadlines.js`, wrapped around every routing
  facilitator client after the settle demotion, so outermost): only an EIP-3009 `exact` payment on a
  network in its table (Base, Polygon, Arbitrum, Celo, Monad, and the retired Optimism, Avalanche and Sei, which take no new payment; never
  Robinhood, Ink, Arc, non-EVM, Permit2 or Gateway batched) with an RPC the late book reads, and
  only the first settle call for a payload (the fallback chain's own calls pass through). Rows come
  from the chain's block time (`src/chain-block-time.js`): chain check from max(2 s, 2 blocks),
  every max(1 s, 1 block); slow over max(6 s, 4 blocks); cap max(60 s, 10 blocks), so a settle
  that succeeds today is never cut and the route's own time still fits the CDN's 100 s first-byte
  window; Celo's cap max(20 s, 10 blocks) and `switch` on Celo only. `SETTLE_DEADLINES` (off, or JSON per network) overrides. The chain check
  (`proveAuthorizationSettled`, then `recoverAlreadyOnChain` with that proof) serves a transfer
  proven to be this payment's before the facilitator answers; while it is claiming, no other outcome
  decides, so a claimed transfer is always the one served. Its reads are bounded per network
  whatever the number of hung settles: one shared head read per check interval (handed to each
  log read), at most `SETTLE_CHAIN_CHECK_MAX_PER_NETWORK` (default 4) log reads at once, each
  settle backing off after a miss (checkEveryMs, doubling to 8 s), no log read while the head
  cannot be read, and the wait cleared when the settle answers. The slow record is per (network,
  facilitator label), per process: `SETTLE_SLOW_AFTER` (default 2) slow settles in a row (over
  slowMs, or cut) mark it slow for `SETTLE_SLOW_COOLDOWN_MS` (default 600000); on a switching row
  with `PAYMENT_SETTLE_FALLBACK` on, the next settle asks that network's fallback candidates first
  (noted with `noteSettleAsked`, so neither the demotion nor the failure chain asks one twice);
  a pre-broadcast refusal hands on, anything else from a fallback ends the settle unconfirmed. One
  settle at or under slowMs clears the mark. The cap throws a 504 SettleError (errorReason
  `timeout`) tagged for `settleDeadlineStopOf`; the settle-failure hook answers any such stop with
  `markUnconfirmedStop` before every other branch (no fallback chain: the transfer may land), so
  the authorization is booked and owed once if it lands. The request keeps the cut payment
  (`noteCappedRequest`), and the idempotency store keeps the route's 200 answer beside the
  unconfirmed 402 when the route replays implicitly and it fits; the same payment for the same call
  (route, query and body digest) sent again is asked of `cappedResendVerdict` (server.js
  `onCappedResend`), only when the refund ledger is the state database (its void marks the evidence
  before a later owed insert; on file stores the kept 402 stands): landed and proven (mined after first seen), the transaction is claimed under the
  payment's own holder (`settle-cap:...`) and the answer served with its receipt, booked once per transfer (`bookCappedServe`: the sale on
  its real rail and wire, MPP when it came through the shim, the served-call counter and the
  payment_settled event); held by
  the late book, its debt row is voided first (`chargedReplayVerdict` over `voidOwedOnResend`; no row
  yet keeps the 402; a debt being repaid refuses as refunded). Anything else keeps the 402
  (`scripts/test-settle-deadlines.js`, `scripts/test-settle-deadlines-pg.js`).
- **Unpaid quote budget:** `src/unpaid-quote-budget.js` bounds bursts of unpaid 402 reads. A
  payment header counts as an attempt (`src/payment-attempt.js`) only when it decodes to an offered
  network or an MPP credential; bytes that do not decode are an unpaid read. The key is the client
  address alone (`clientKeyOf`: `limiterKey(req.ip)`, an IPv6 /64 as one); the User-Agent is kept
  for the log line only. From Cloudflare's shared Worker egress address (2a06:98c0:3600::103) the key
  is the address plus the User-Agent token, under a ten-times whole-address ceiling. Only our signed probes are exempt (`isSynthetic`, server.js `isSyntheticRequest`: the
  HMAC `X-Heartbeat-Token`); a User-Agent naming us is counted like any other, and a
  self-declared named indexer or crawler reads against `NAMED_CLIENT_BUDGET_MULTIPLIER` (10) times
  the budget on the same address count, never a pass.
- **Challenge size:** `scripts/test-challenge-size.js` keeps the 402 header under what a buyer
  can echo back; `scripts/test-bazaar-contracts.js` validates every 402 against the protocol's
  own schema. One header line, measured as `name: value`, is bounded at 8,190 bytes (aiohttp's
  default) on every line but the default PAYMENT-REQUIRED (`scripts/test-challenge-size.js`), and on
  every line of the compact 402 (`scripts/test-402-real-clients.js`, which also has five real clients
  read the full-rail 402). The default PAYMENT-REQUIRED is never shortened: the Bazaar harvests its
  accepts and extensions whole. `scripts/test-402-header-budget.js` boots every rail and switch (the
  three Lightning wires, card, sessions, offers, Gateway, upto) and holds every route's 402 header
  block, read on the wire, to 16,384 less production's own bytes (1,100) less 512; Node's fetch reads
  the largest. The MPP evm challenge's meta holds only the accept fields its request does not state
  (`challengeMetaValue`, rebuilt by `acceptFromChallenge`), no MPP evm challenge is minted for a
  Gateway batched accept, builder-code and payment-identifier carry `{ type: "object" }` as their
  schema (mppx's codec drops the whole extensions map when one has none), and the loopback to our
  own routes reads with a 256 KiB header limit (`src/loopback-dispatcher.js`).
- **402 body mirror:** `src/payment-required-body.js` copies the decoded PAYMENT-REQUIRED object
  into the JSON body of every paywall 402 (header authoritative, header keys win, our fields
  kept); a refusal that explains itself (a `hint`, or a problem's `detail`) gets the offer and
  no `error`, so `error`-first clients read the explanation. Keyed on the header, so
  settle-failure, credits and Tempo/Stripe direct 402s are untouched. It wraps `res.send`, so it
  is mounted before the MPP shim and the Tempo/Stripe gates.
- **Compact PAYMENT-REQUIRED header:** `src/payment-required-compact.js` serves a header under
  8 KB to a request that sends `X-Payment-Compact: 1` (or an aiohttp user agent) while the body
  mirror keeps the full offer; each accept is copied unchanged. On by default;
  `PAYMENT_REQUIRED_COMPACT=off` (or `PAYMENT_REQUIRED_BODY=off`) turns it off, and every text
  surface that describes it reads the same switch (`paymentRequiredCompactEnabled`).
- **MPP offers by client:** `src/mpp-offer-gate.js`. A request whose User-Agent starts with a prefix
  in `MPP_OFFER_WITHHOLD_USER_AGENTS` (comma list, matched without regard to case; default
  `python-httpx/`; `off` turns it off) gets a 402 with no `WWW-Authenticate: Payment` challenge
  (evm, tempo or card); the PAYMENT-REQUIRED header and the body are unchanged, and that 402 varies
  on `X-Payment-Offers` and `Accept-Payment`. `X-Payment-Offers: mpp` (or `all`, a comma list)
  restores the challenges, and so does an `Accept-Payment` header with one well-formed
  `method/intent` entry whose q is not 0 (MPP client libraries send it; a payment manager that
  prefers MPP and stops on its failure sends neither);
  a request that arrived with `Authorization: Payment` is never gated (the raw header list and
  `req.mppCredential` are read, since the shim removes the header). The evm shim, the Tempo
  appender and the card appender all ask `mppChallengesSuppressed` (`src/mpp-fallback.js`), which
  answers the wrong-domain steering and this gate, each decided once per request. The `/mcp`
  loopback sends no client User-Agent, so connector answers are not gated. Counts (withheld,
  optedIn) per process on the operator view of `/api/gateway-status`
  (`mppEvmDomainFallback.offerGate`); the public view is unchanged
  (`scripts/test-mpp-offer-gate.js`).
- **402 `payment` block:** `src/payment-guide.js`: a first-contact 402 body carries `payment`
  (this request's dollar price on the primary network through `priceForNetwork`, or on the first
  network offered when the route does not offer the primary; one sentence on paying; `noWallet`
  on a proof-of-work tool; `quote` with the caller's own model, request bytes and output cap on a
  body-quoted route, never a rate or cost; links to `/llms.txt`, `/agents.md#pay`, `/mcp` and the
  refund terms document `/.well-known/agent402-refund-terms.json`).
  Body only, keyed on the PAYMENT-REQUIRED header. A refused payment carries none: an x402
  header that decodes and is refused, or an `Authorization` credential, keeps its own
  explanation. An x402 header that does not decode is removed at intake
  (`src/payment-header.js`), so its 402 is a first-contact answer and carries the block beside
  `reason: malformed-header`, whose hint names the shape it read as and what to send. Intake reads
  two safe variants of the standard encoding (raw JSON, or a percent-escaped copy of base64 or raw
  JSON) only when they hold a well-formed payment (`isWellFormedPayment`: x402Version 1 or 2, a
  `payload` object, scheme and network as text) and rewrites them to the canonical base64, so every
  later reader sees the standard bytes; a standard header is untouched
  (`scripts/test-payment-header-shape.js`). A payment that names a non-EVM network and whose signed transaction text
  (`payload.transaction`, each `payload.paymentGroup` entry) is not strict base64 (`isStrictBase64Text`,
  `src/base64-bytes.js`: A-Z a-z 0-9 + /, end padding only) is removed at intake the same way and
  answered `reason: transaction-encoding` (`transactionEncodingFault`), before any verify: decoders
  disagree on such text, so a reader could name other bytes than the rail settles. The Algorand payer
  and expiry readers decode as `@x402/avm` does (`scripts/test-transaction-encoding-intake.js`,
  `scripts/test-base64-reader-spellings.js`). Every other field and the header are unchanged
  (`scripts/test-payment-guide.js`). Rollback lever:
  `PAYMENT_GUIDE_402=off`.
- **Funding next step:** `src/next-step.js`: a refusal the verify hint answers with `fund-wallet`,
  `lower-price-route` or `fund-gateway-deposit` also carries `nextStep` (`state`, `whoActs`,
  `command`, `fund` from `needs`, `wait` with the Retry-After); the request is marked
  `__paymentNextStepState` for the funnel. payment.info carries the general `emptyWallet` block
  (`scripts/test-next-step.js`).
- **Funnel discovery window:** `FUNNEL_FOUND_WINDOW_MS` (default 21600000, 6 hours; at least 1 minute) is how long the funnel links a caller's last discovery read to its later paid-route calls (`src/funnel-sources.js`).
- **Funnel discovery cap:** `FUNNEL_FOUND_CAP` (default 50000; at least 100) is the most callers that trail holds, in memory per replica, keyed on a per-process hash of the address.
- **Funnel price readers** (`priceReaderSettings`, `src/funnel.js`; the operator's view of callers that read a price and never paid, each setting a whole number of at least 1): `FUNNEL_CRAWLER_MIN_PRICES` (default 10) distinct prices read in a day at or past which a caller that never tried to pay is counted a likely crawler; `FUNNEL_DISCOVERY_WALK_PRICES` (default 4) distinct prices after a discovery document at or past which its day reads as a walk; `FUNNEL_BUYER_MAX_PRICES` (default 3) the most distinct prices from a direct URL or a lookup that still reads as a likely buyer; `FUNNEL_PRICE_READER_CAP` (default 20000) the callers followed per process per day.
- **Funnel retries** (`FUNNEL_DEFAULTS`, `src/funnel.js`): `FUNNEL_RETRY_WINDOW_MS` (default 1800000, 30 minutes; at least 1 minute) is how long a caller's first unpaid probe waits for a credential from it before it reads `neverRetried`; `FUNNEL_CALLER_CAP` (default 50000; at least 100) is the most callers that window holds per process, keyed on a per-process hash of the address.
- **Tempo currencies:** `src/tempo-currencies.js` holds the Tempo dollar tokens (USDC.e, PathUSD,
  OUSD: six decimals, the same address on mainnet 4217 and testnet 42431) and the names
  `TEMPO_CURRENCY` takes for them (`usdc`, `pathusd`, `ousd`). One tempo/charge challenge per entry,
  in order, and a stock mppx client pays the first, so production lists USDC.e first and OUSD after
  it (`TEMPO_CURRENCY=usdc,ousd`, plus any other entry it keeps); a buyer that holds OUSD picks the
  OUSD challenge wherever it sits. Unset or empty, the setting reads as `usdc,ousd`
  (`TEMPO_DEFAULT_CURRENCY`; pathUSD alone before 2.29.15), and every reader of it asks
  `tempoCurrencyList`, so they agree on what unset means. The paywall package's table
  (`tollbooth/tempo.js` `TEMPO_TOKENS`, default USDC.e then OUSD) and the stdio package's
  (`mcp/mpp-pay.js` `TEMPO_CHARGE_TOKENS`) name the same three tokens
  (`scripts/test-tempo-ousd.js`, `scripts/test-known-assets.js`). Each token is one more
  challenge on every 402 (about 430 header bytes), and the session challenges are the first offer
  left out for room, so a third token costs session offers on the largest routes
  (`scripts/test-402-header-budget.js`). The gate takes only a listed currency. The offers label, the
  dollar readers (`src/price-usd.js` by address only, since the ticker OUSD also names an 18-decimal
  token elsewhere; `src/sanctions-screen.js`) and the /revenue Tempo row read the same list. A
  refund goes out in the paid token and pays its fee in it (`scripts/refund-run.js`), so the Tempo
  refund wallet holds OUSD before an OUSD sale can be refunded (`scripts/test-tempo-ousd.js`).
- **Tempo gas sponsorship (per call):** `src/tempo-charge-sponsor.js`, off unless
  `TEMPO_GAS_SPONSORSHIP=on`. Decided when the 402's tempo challenge is minted (a sponsored
  challenge carries `methodDetails.feePayer: true`), never at settlement: a sponsored credential
  cannot settle unsponsored, so every limit only makes the NEXT challenge the ordinary one (the
  buyer pays its own fee), never a refusal. The payer is the subscription gas sponsor
  (`TEMPO_SUBSCRIPTION_FEE_PAYER_KEY`, fees in PathUSD); a sponsored credential is screened and
  settled by this server (`sponsorMethod` in `src/mpp-tempo.js`, over `TEMPO_RPC_URL`) in either
  relay mode. Paused under `TEMPO_GAS_SPONSOR_RESERVE_USD` (subscriptions keep that share, and
  the sponsor's low word reads low under it while on), while the subscription ceiling reads
  reached, past the 24 h caps (service-wide `TEMPO_GAS_SPONSOR_DAILY_MAX_USD`, default 5, and per
  payer's client `TEMPO_GAS_SPONSOR_PAYER_DAILY_MAX_USD`, default 1, both counted in fee bounds; one
  transaction's fee is bounded by `TEMPO_GAS_SPONSOR_MAX_FEE_USD`, default 0.01, at most 1), with no screen list, or
  while signing is halted. A sponsored pull from a sender the gate cannot prove is declined before
  any claim (`fee-sponsor-declined`, 402) and that client is not sponsored for a day. Each send is
  booked by its fee bound; the co-signed transaction id is kept for the chain-truth confirm
  (in memory: a restart inside a pull's validity loses it). Operator view
  `/__operator/tempo-gas-sponsorship.json`.
- **Tempo push refusals:** `src/push-refusal-body.js`: for a push credential the Tempo gate
  restates a 4xx JSON body's not-charged sentence and sets `charged`, `transferClaimed`, `refundOwed`.
- **Tempo retired original keys (T14, TIP-1113):** a pull whose sender rests on the account's own
  key (a primitive envelope, a keychain envelope signed by that key, an inline key authorization it
  signed) is verified only while the account's code is not the configurable-account marker `0xef`
  (`verifyOriginalKey` in `createTempoGate`, one cached `eth_getCode` on `TEMPO_RPC_URL`, wired in
  server.js). Retired: the pull is refused before any claim or broadcast (`original-key-retired`, or
  `sender-unverified` on a route that spends first). Unreadable: the sender stays unverified (a spending route answers 503).
  Subscription reuse (an existing subscription handed back to a re-sent credential, `activateFromCredential`
  in `src/mpp-subscriptions.js`) reads the recovered payer the same way first (`subscriptionSignerState`,
  bounded by `SUBSCRIPTION_SIGNER_CHECK_MAX_MS`): retired is refused 402 `original-key-retired` (a settled
  first payment with no record of ours is booked owed instead of rebuilt), unreadable answers 503 with
  Retry-After; reuse sends no payment either way (`scripts/test-mpp-subscription-retired-key.js`).
- **Unread share of a partial answer:** `UNREAD_SHARE_CLASSES` (`src/tools/crawl-large-price.js`, a named
  list: the large crawl, `funding-screener`, `onchain-sql`) books the share a partial answer did not read by
  the large crawl's rule (`src/unread-share.js`): on every rail the refund run repays a share on (an x402
  exact payment on any chain it settles on, a Tempo charge; the Tempo payer is booked once its chain read is
  done), owed once a settlement under `<tx>#unread` beside any whole-charge debt (the two never exceed the
  charge); a credits or upto call is charged the read share; a card, Lightning (repaid whole to the buyer's
  claim invoice), a Tempo session call and an x402 channel call (no transaction to prove) keep the full charge
  and answer `refund: "not-repayable-on-this-rail"`; a step and a `/ref` run owe nothing. Fields: `unreadShare`,
  `payment`, `owedUsd`, `refund`, `refundStatusUrl` (`scripts/test-unread-share.js`, one case per rail).
- **Tempo challenge nonce:** every Tempo challenge carries `_mpp_nonce` in its HMAC-bound opaque
  (`mintTempoChallenge`); mppx 0.22+ refuses a push or proof credential for a challenge without one.
  `src/mppx-store.js` implements the owner-aware `tryClaim(key, expires, owner)` and the atomic
  `releaseClaim(key, owner)` mppx 0.22's Tempo charge requires of a custom store.
- **Algorand network id:** `src/avm-network.js`: the CAIP-2 (32-character) id is what every 402
  carries; the genesis-hash spelling is folded on the paid path (`src/x402-v1-accepts.js`) and read
  as an alias in seller rows and the buyer.
- **Replay store word:** `/api/gateway-status` reports `replayStore` (ok or pending). pending means a
  settled payment's consumed mark could not be written to the shared store yet; one shared retry loop
  writes it, and the local consumed mark keeps the payment from running again meanwhile. It reads
  `local` for a minute (`CLAIM_FALLBACK_HOLD_MS`) after a claim that fell back to one process's own
  claim because the store did not answer. A second
  word, `alert`, reads `sustained` once pending, or a run of such fallbacks, has held ten minutes without a break
  (`REPLAY_STORE_ALERT_AFTER_MS`); the status Worker and `heartbeat.yml` page on it ("Replay store
  marks PENDING (Redis)") and close on `ok`.
- **Paid-quote trust:** an address with a settled paid 200 gets 10x the unpaid price-check figures for
  10 minutes after each paid call (`PAID_CLIENT_QUOTE_MULTIPLIER`), keyed by an HMAC of the client key.
  On `/v1/metered` the raise is earned per call: past the plain figure each settled `/v1/metered` call
  grants `METERED_QUOTE_CREDITS_PER_CALL` (2) quotes, held up to the raised per-minute figure for the
  window, on this process only (`src/paid-quote-trust.js` `creditMetered`).
- **Listing content type:** a tool def's `mimeType` (`src/tool-media-type.js`) is the type its x402 listing, `/openapi.json` and `/api/pricing` state. `X402_BINARY_LISTINGS` (default on: unset or any value but `off`): a binary route's x402 listing carries its content type, output type `binary` and a string sample naming its bytes; `off` returns every 402 header, body and discovery extension to the earlier shape (`application/json`, output type `json`, the tool's `legacyListingExample`). `/openapi.json`, `/api/pricing` and the tool pages do not read it. It is read once when the payment middleware is built, so a flip takes effect on restart. `scripts/bazaar-validate.js` with no arguments checks the flagship set plus every `/api/pricing` row whose `mimeType` is not JSON (at most 12 more) and ends at `BAZAAR_VALIDATE_DEADLINE_MS` (default 8 minutes), reporting what it did not reach as unreadable.
- **Referral copies (`/ref/<slug>`, off by default):** `src/referral-gate.js` (the gate), `src/referral-settle.js` (the facilitator client), `src/referral-chain.js` (chain reads), `src/referral-proof.js` (the receipt rule, import-free), `src/referral-book.js` (the durable book), `src/referral-answers.js` (owed answers at rest), `src/referral-run.js` (the run scope). Paid mode only, and only with every REQUIRED setting present and usable: `REFERRAL_PAY_TO` (the referral network's split contract), `REFERRAL_MERCHANT_ID` (this merchant's id on that contract, a decimal number), `REFERRAL_PAYOUT_ADDRESS` (the wallet the contract pays this merchant's amount to; not the pay-to contract), `REFERRAL_FACILITATOR_URL` (https), `REFERRAL_SIGNER_KEY` (32-byte key that signs facilitator requests; an unusable one leaves the gate off, never fails the boot; the router worker's environment drops it), `REFERRAL_SLUGS`, `REFERRAL_SETUP_URL` and `REFERRAL_COMMISSION_BPS` (`default:<bps>,<slug>:<bps>`; no built-in rate; every slug must be named or covered by `default`; read for the least a payout must carry for the proof, and to book a success whose receipt cannot be read yet). Optional, with defaults: `REFERRAL_ROUTED_TOPIC` (topic0 of the split contract's routed-payment event; the documented one), `REFERRAL_FEE_BPS` (0), `REFERRAL_DEADLINE_MS` (25000, handler budget), `REFERRAL_SETTLE_MS` (60000, the `/settle` call waits for the receipt and the facilitator answers it within 55 s, `REFERRAL_SETTLE_ANSWER_MS`; a value under 55 s is a boot warning, `referralTimingWarnings`, since a settle answered after it is read from the chain instead), `REFERRAL_VERIFY_MS` (10000), `REFERRAL_SETTLE_RESERVE_MS` (10000), `REFERRAL_MAX_VALIDITY_MS` (900000), `REFERRAL_VERIFY_SIGNED` (on; `off` sends `/verify` unsigned), `REFERRAL_RECEIPT_WAIT_MS` (4000) and `REFERRAL_UNCONFIRMED_MAX` (5), `REFERRAL_UNRECOGNIZED_READS` (5, full readings of a receipt the proof rule does not recognize before an expired entry is closed to the operator record), `REFERRAL_SEND_IDLE_MS` (15000) and `REFERRAL_SEND_MAX_MS` (120000, the bounds on one answer's send), `REFERRAL_SHORT_NET_MAX` (3; 0 never stops a slug), `REFERRAL_MAX_ANSWER_BYTES` (64000, the most bytes of one answer the network passes on to a buyer; 1024 to 8 MB, anything else reads as the default; stated in every `/ref` 402 as `answerBound`, and a call whose answer was over it is remembered for `REFERRAL_OVERSIZED_CALL_MS`, one hour, at most `REFERRAL_OVERSIZED_CALL_MAX` calls, and refused 413 `beforePayment` with nothing run, before a buyer signs again), `REFERRAL_OVERSIZE_ALERT` (30, answers over that bound from one client address in the unsettled-run window before the word reads attention; an alarm only), `REFERRAL_MIN_NET_BPS` (none; `default:<bps>,<slug>:<bps>`, a slug's stop floor as a share of the price) and `REFERRAL_PRODUCT_IDS` (none; `<slug>:<0x 32-byte id>`), both optional and both leaving the gate off when malformed, `REFERRAL_UNSETTLED_MAX` (3), `REFERRAL_UNSETTLED_HARD_MAX` (40) and `REFERRAL_UNSETTLED_GLOBAL_MAX` (12) per `REFERRAL_UNSETTLED_WINDOW_MS` (900000), `REFERRAL_PAYER_INFLIGHT_MAX` (8), `REFERRAL_MAX_INFLIGHT` (24), `REFERRAL_OWN_FAULT_MAX` (3) and `REFERRAL_OWN_FAULT_COOLDOWN_MS` (60000), `REFERRAL_HANGUP_KEY_USD` and `REFERRAL_HANGUP_GLOBAL_USD` (the direct routes' sizes) per `REFERRAL_HANGUP_WINDOW_MS` (one day), `REFERRAL_SWEEP_MS` (60000), `REFERRAL_BOOK_FILE`, `REFERRAL_ANSWER_DIR`. Invariant: deadline + settle reserve + verify wait fit the 60 s the 402 asks a buyer to sign for (a configuration past it leaves the gate off; the defaults, 45 s, also fit the 55 s the facilitator's settle answers within); the settle call may run past `validBefore`, since it waits on a transaction submitted inside it. With the settings absent nothing is mounted: `/ref` answers exactly as any unknown path (status, body, headers) and `/api/gateway-status` carries no referral word; FREE_MODE never builds the gate. Every dependency the server passes the gate is required: one missing leaves the gate off.
- **Bring your own key (`src/upstream-key.js`, off unless `UPSTREAM_KEY=on`):** a tool in `UPSTREAM_KEY_TOOLS` (each naming a provider in `PROVIDERS`: hosts, key shape, the advice its copy gives) takes the buyer's own key in `X-Agent402-Upstream-Key` and is priced at the own-key price (the lowest flat catalog price, never above the tool's list; derived, never typed). **Off:** `takeUpstreamKey` still removes the header from `req.headers` and `req.rawHeaders` without reading its value, nothing is held, no gate acts, every quote, 402, settlement and booking is the one a build without the feature makes, and every copy function returns the empty string (the tool sentence, `/llms.txt`, `/llms-full.txt`, the OpenAPI parameter, the `/privacy` item, the `/terms` item with its date `UPSTREAM_KEY_TERMS_DATE`, the changelog entry's `shownWhen`). **On, in mount order:** intake (first middleware; the key lives in a WeakMap keyed by the request); `upstreamKeyTransport` after the client address is resolved: a key known to have arrived over plain HTTP is 400 `upstream_key_sent_in_clear` on every route (an `http` claim in X-Forwarded-Proto, Forwarded or CF-Visitor is believed from any peer, since it can only refuse; `https` only from a TLS socket, or a plain socket from a trusted proxy (`TRUST_PROXY_HOPS` of 1 or more, or `req.viaCdn`) with no `http` claim; a plain socket from any other address is http whatever its headers say; loopback is exempt unless its forwarding headers name a remote client and claim http); `upstreamKeyBound` (over 256 characters: 400); `upstreamKeyGate` after the Tempo, card and credits gates and before the paywall: a malformed key is 400, a payer or client address in its cool-down is 429 `upstream_key_cooldown` with Retry-After (`UPSTREAM_KEY_REFUSED_MAX` keys the provider refused inside `UPSTREAM_KEY_COOLDOWN_MS`, recorded against the VERIFIED payer and `req.ip` by `runWithUpstreamKey`, read against the claimed payer; a bounded per-process map; a served call does not shorten it; the call without the header is always sold), another rail's credential is 400 (`OTHER_RAIL_MARKS`: every mark the Tempo, card and credits gates set, the pre-handler ones included; a new gate mark is added there), else the key is applied. **Three readers of an applied key:** the x402 price function (the paywall resolves the price again from the paid request, so a payment signed at the own-key price without the header is a 402 at list before any facilitator is asked), the books (`quotedPriceUsd` and `settledPriceUsd`, server.js: the non-EVM rails read no signed amount, `scripts/test-upstream-key-rails.js`) and the tool's handler (`upstreamKeyFor`). The handler sends the key only to its provider's hosts, never ours in its place; a refused key is 401 or 403 `upstream_key_refused`, `charged: false`. Calls inside `runWithUpstreamKey` are left out of the egress meter and the hard ceilings; outcomes per tool since boot, the switch state and the cool-down's size are on `/__operator/upstream-key.json` (no key, payer or address). A listed tool is never sold under `/ref` (below) and is left out while `REFERRAL_SLUGS` names it. Suites: `scripts/test-upstream-key.js` (both switch states), `scripts/test-upstream-key-rails.js`, and the real-gate cases in `scripts/test-mpp-stripe.js` and `scripts/test-payment-refusals-gates.js`. A rail that takes money before the handler never claims a keyed request first: the Tempo gate's input check answers the key's refusal (`upstreamKeyOtherRailRefusal`: malformed, cool-down, x402 only) before a pull credential is validated and before a push transfer is claimed, so a push transfer is booked as owed until the credential comes back without the header; the key gate itself never refuses a transfer already claimed (`claimedOf`), it drops the key and the call runs at that rail's list price. The cool-down keys a client address by `limiterKey` (an IPv6 /64) and a payer by the address the payment header names on any x402 rail (the reader handed to `configureUpstreamKeys`: `payerFromRequest`, else `nonEvmPayerFromRequest`, case kept), under which a refusal is recorded as well as under the verified payer (`scripts/test-payment-refusals-gates.js`, `scripts/test-upstream-key-rails.js`).
- **AWS Marketplace front door (`/aws/<slug>`, off by default):** `src/aws-marketplace-gate.js`, on the AWS Marketplace seller SDK (`@aws/fiat-extension-for-x402`, pinned, imported only when the gate is built). Buyers pay through Amazon Bedrock AgentCore payments with the AWS Billing connector, in USD on their AWS bill. Each route's 402 carries one offer, x402 `exact` on `aws:base` in `iso4217:USD`, with a quote signed by our key (issuer `BASE_URL` + `/aws`, the endpoint URL registered for the listing; `/aws` itself answers the first listed tool's 402); the public key is at `/aws/.well-known/jwks.json` (the listing's JWKS URL). Paid mode only, and only with `AWS_MARKETPLACE_QUOTE_KEY` (PEM or base64 of it; its presence is the switch), `AWS_MARKETPLACE_QUOTE_KEY_ID` and `AWS_MARKETPLACE_PRODUCT_ID` (`prod-...`); optional `AWS_MARKETPLACE_SLUGS` (default the listing's tools, grouped with the notice each is sold under in `src/aws-listing.js`; two held slugs are named there; boot refuses resale-barred and not-cleared (no `markResaleCleared` mark and an upstream to clear: `src/resale-terms.js`) and caller-named-URL slugs (an input field that names a page, file or feed to fetch, `callerUrlFields`) first, then identity-bound, lasting-effect, outside-seller, long-running, model-backed, per-request-priced, byte-answer and own-host-example slugs, with one line each), `AWS_MARKETPLACE_QUOTE_SECONDS` (300), `AWS_MARKETPLACE_RETRY_MAX` (2), `AWS_MARKETPLACE_QUOTES_PER_MIN` (60), `AWS_MARKETPLACE_PAID_PER_MIN` (120), `AWS_MARKETPLACE_PAYMENT_JWKS_URL` (an AWS https host or loopback only) and `AWS_MARKETPLACE_JWKS_EXTRA` (a next key published ahead of a rotation; verifiers cache keys an hour). AWS captures the payment when it issues the token, before our handler: so an input refused before the run never gets a quote (unpaid) or leaves the payment unused (paid); the verified `payment_id` (never the payload's) is claimed once in Redis (this process's memory if Redis does not answer: fail open, the buyer has paid) after every SDK check including DPoP (proof ids in the same store); a run that does not end in a delivered 200 gives the payment back up to `AWS_MARKETPLACE_RETRY_MAX` more attempts in its validity, and a handler's "nothing was charged" is dropped from the error it passes on (`withoutChargeSentences`, `src/not-charged.js`: the payment was taken before the run, and the body's `paymentUsed` and `note` state it); EVERY attempt that ends without a delivered 200 (a failed run or a hang-up, first attempt included) is recorded at once in `src/aws-unanswered.js` (one JSON document: the state database row, else the file `AWS_UNANSWERED_FILE`, default `/data/aws-unanswered.json`; at most 2000 entries, 400 days; one entry per payment id with its first and last times, attempts made and left, the payment's validity, status and reason, price; no buyer id or input) with whether the payment can still be retried (`retryable`); a served resend of that payment marks it `served`, and `POST /__operator/aws/reviewed {"paymentId"}` marks it `reviewed`. An entry neither answered nor reviewed whose payment can no longer be retried (no attempts left, or its validity passed) reads owed past `REFUND_OWED_NOTICE_MINUTES` and aging past `REFUND_OWED_ALARM_HOURS` (`awsUnansweredWord`): folded into `refundsOwed` on `/api/gateway-status` with the sub-word `aws` (`none` / `owed` / `unknown`, present only while the gate is built), so the status Worker and `heartbeat.yml` page under the refunds issue. Listed with the word and counts on `/__operator/aws.json` (`unanswered`, `chargedWithoutAnswer`); the buyer-facing rule is one sentence (`src/aws-unanswered-copy.js`) printed by `/aws/start` and `/terms`. A billing adjustment is the owner's, by invoice, through AWS Marketplace; `refund-run.js` never pays these. A served 200 is booked once on the private rail `aws` (`src/paid-rails.js` `PRIVATE_RAILS`: no public reader returns its row; every public figure counts it; the by-source breakdown, `src/revenue-sources.js`, is operator only at `/__operator/revenue-by-source.json`, where it is its own `aws` source, and no public body carries `bySource`), transaction the payment id, no payer (the AWS buyer id is not stored). The operator reads those rows as the durable sales record `sales` on `/__operator/aws.json` (`awsSalesPage`: rail `aws` only, newest first, each `{at, slug, priceUsd, paymentId, internal}`, `?limit=` 1 to 500, default 100, `?cursor=` the page's `nextCursor`, with `allTime` and `recent` (30 days) counts and dollars, `outside` leaving out internal rows; kept across deploys, read with the gate on or off; `sinceBoot` and `recentBuyers` reset on deploy); no public reader returns it (`scripts/test-aws-sales-record.js`). The /revenue headline pair (`allTimeExternalAllCount`/`Usd`, `src/revenue-ledger.js`) adds the outside `aws` sales from the ledger (`awsMarketplaceSales`, an aggregate: `allTime.awsMarketplace` on `/api/revenue`), since no chain the scan reads carries them, and the page names the share ("plus $Y through AWS Marketplace") only while it is above zero; throughput does not count them (`scripts/test-revenue-aws.js`). A sale whose verified buyer (`sub`) is listed in `AWS_MARKETPLACE_OWN_BUYERS` (exact strings, never printed), or whose request carried an `X-Agent402-Own-Buy` header equal to `AWS_MARKETPLACE_OWN_BUY_KEY` (a secret of at least 32 characters, else off; SHA-256 digests compared with `timingSafeEqual`), is booked internal like any payment of ours. AWS's payment tokens for our own buys carry no `sub` in practice, so the key is the route that works for the per-release test buy. The header leaves every request first (`awsOwnBuyIntake`, mounted next to `upstreamKeyIntake`; only its digest is held, in a WeakMap), and it changes nothing else: same quote, price, 402, limits, retries, unanswered book, answer body and headers; a wrong or missing key books as outside (`scripts/test-aws-marketplace-gate.js`). /aws has no CORS answer, so no allow-list names it; an earlier own buy is marked internal by `POST /__operator/aws/mark-own-sales` (`{"paymentId"}` or `{"from","to"}` at most a day apart; a dry run unless `"apply": true` (the JSON true only); at most 50 rows per call, and the answer's `more: true` says other rows match, so call again; `markAwsSalesInternal`). Nothing an `/aws` answer adds points at this server's other surfaces: refusals drop `howToCall`, and every answer, a served 200 included, drops a string naming this host or a path a direct route answers on (`ownPaths`: every catalog route plus `/mcp`, `/llms.txt`, `/openapi.json`, `/agents.md`, `/api/pricing`, `/api/find`; sql-guard's `verifyWith` is one), unless the caller's own input names it. **Rate limits** (`createAwsRateLimits`, one fixed minute window in this process, keys are digests): an unpaid request (quote or refusal) per client address (an IPv6 address by its /64) at `AWS_MARKETPLACE_QUOTES_PER_MIN` (60), and a paid request whose payment was never accepted for a run, per AWS buyer (the verified token's `sub`) and per client address, at `AWS_MARKETPLACE_PAID_PER_MIN` (120) each; past either a 429 with `Retry-After` and `errorReason: rate_limited` (a paid one also `paymentUsed: false`: the same payment is still good). A payment already accepted (claimed for a run once, `claims.accepted`) is never counted or refused, so a resend after a failed run always runs. Counted on `/__operator/aws.json` (`limitedUnpaid`, `limitedPaid`). With the switch off nothing is built or mounted and `/aws` answers as an unknown path; the direct routes' 402s are byte-identical either way (`scripts/test-aws-marketplace-gate.js`). **Listing surfaces** (only while the gate is built): `/aws/start` (`src/aws-start-page.js`, the listing's fulfillment URL; not indexed; no site nav or footer; links only to `/aws` addresses, AWS's docs and the support mailboxes) lists the served tools by group with catalog price and purpose, the data handling, the refund rule from the gate's settings and the limits; `/aws/openapi.json` (`src/aws-openapi.js`) is OpenAPI 3.1 with only the served operations under the one server `BASE_URL/aws`. Every /aws description (the 402 listing, the page, the document) is `awsDescriptionOf`: the catalog description less each sentence naming a catalog slug the gate does not serve, a path or host of this server, or a sales word (`scripts/test-aws-start-page.js`). The `/llms.txt` head link and Link header are not added under `/aws` while the gate is mounted. `/terms` has an AWS Marketplace purchases section while `awsMarketplaceOffered()`. No reconciliation reader yet: the SDK offers none; AWS's seller reports and data feeds carry the `agentic_commerce_default` usage in dollars.
  **Surface.** A `/ref` route is a public endpoint: anything it answers (a 402, a refusal, a paid answer, an owed-back answer) is readable by any buyer who calls it, so it carries only what the public route would answer for the same call and nothing private (no cost, margin, book or operator detail). A standalone gate mounted before every payment gate (GET, HEAD, POST; the canonical spelling `/ref/<slug>` only: any other, a trailing slash included, is a JSON 404, never a redirect): no catalog entry, no rail, no discovery surface, `X-Robots-Tag: noindex`; while mounted, `/ref` is a JSON API path with the API routes' CORS. Its 402 (JSON body only) has one accept: exact, Base USDC, `payTo` the split contract, `extra.authorizationType` `ReceiveWithAuthorization`, and the amount the direct route's Base accept carries for the same request (`quotedPriceUsd` through `priceForNetwork`; never higher), with the referrer token echoed in `extensions` byte for byte (a token over 8192 characters or not printable ASCII is not echoed). It tells the buyer what the call returns before it pays: `resource.description` is the description the catalog publishes (`/api/pricing`; a direct route named in it reads as its slug, and a sentence that still names this host or one of its paths is left out), and `extensions.bazaar` is the block the public route lists in its own 402 (`publicBazaarOf`, src/payments.js: info.input and schema, the method written in by the vendor's own extension), with the two shortened-example notes that name the spec reworded and any other string that points home dropped (`scripts/test-referral-listing-parity.js`: every eligible published slug, against the public 402, inside the challenge budget). **An empty request** (no query, and no body or a JSON body of exactly `{}`) runs the tool's published example (`def.discovery.input`): the 402 quotes that example and the paid call runs exactly it; any other body (text, a form, a JSON array) is served as the direct route serves it. **A buyer's own request** (the network forwards a method, a raw body with its content type and a query) is read by the one input construction the direct route uses (`handlerInputOf`: query and JSON body merged, the body winning, envelopes unwrapped; a body that is not JSON is not read, on either route), priced by the same quote and run on that input; the suite pays each shape on both routes and compares the answers. An input with a required field missing is refused by the direct routes' pre-payment check (`preValidateInput`) before the authorization is claimed; an input the HANDLER refuses (a 4xx of the caller's own, not one attributed upstream) is answered with the tool's `expected`, `required` and `example`, as the direct route's is, never the ready-to-run call. An unpaid body the direct route refuses before payment is refused the same way. A refusal's ready-to-run call is dropped, and the chat tiers' hints that name a route are left out at their source inside a referral run (`routeHint` / `inReferralRun`); a new hint in an admitted tool's answers goes through `routeHint`. The load-shed list, the unpaid-quote budget (its 429 has `/ref` text of its own), the metered quote limiter, the refused-credential limiter and the body parsers read the `/ref` twins.
  **A paid call, in order.** Local checks, before anything leaves this server: `to`, the exact value, the payer's own ECDSA signature over the ReceiveWithAuthorization (v 27/28 or 0/1, or compact; a contract wallet's signature is not taken); an answer already kept for this payment (below); then validity for the whole run (deadline + reserve + verify) and no further ahead than `REFERRAL_MAX_VALIDITY_MS`; the direct route's payer screen, strict here (`noList: "refuse"`, `src/x402-payer-screen.js`): a listed payer gets the same 403, a payer on `WALLET_BLOCKLIST` a 403 `wallet_blocked`, and with no sanctions list loaded every payment a 503 `payer-screen-unavailable` with Retry-After, counted `refusedUnscreened` (a screen that throws answers 503 too: fails closed); a full book (503 here, before anything runs); the drain check; the input pre-validation; the bounds on calls waiting for `/verify` (route-wide 4 x `REFERRAL_MAX_INFLIGHT`, per payer `REFERRAL_PAYER_INFLIGHT_MAX`, per address 4 x that); the unsettled-run lane (below); the claim in the gate's own replay guard; the own-fault hold (below); **the chain head, read and kept before `/verify`** (no head readable: 503, nothing runs); the facilitator's `/verify`, always, sent the payment REBUILT from the fields this server validated (`normalizedPayment`: the quoted requirement as `accepted`, the checked signature and six authorization fields, the two attribution strings; never the buyer's object passed through). A verdict on the payment is the documented `isValid: false` or a JSON 400 (the buyer's refused credential: 402, counted by the credential limiter); an intermediary's 403 or 429, a page that is not JSON or a 5xx is a 503 counted against nobody. A run slot (`REFERRAL_MAX_INFLIGHT`) is taken only once the payment has verified. Only then the handler, chat bodies forced non-streaming before the quote, under the deadline, presented to it as the end of its payment window (`presentRunWindow`) and as a ceiling on its handler budget (`withBudgetCeiling`), so upstream work is cut off at the deadline. Boot serves a slug only when its upstream terms are cleared for resale through a third party (a definition marked `markResaleCleared` beside its handler, naming the source, or a tool that reaches no upstream: `src/resale-terms.js`; the same rule on `/aws`; anything else is refused with `RESALE_NOT_CLEARED_REASON`, a raw pass-through marked barred with its own reason), and only when the deadline can end its upstream work (a pure-CPU tool, a chat tier, a handler under `underBudget`, or a definition marked `endsAtCeiling`, `src/run-ceiling.js`: its reads carry fixed timeouts of their own, each cut short by the run's ceiling, with no lookup, request, retry or connection started after it; a handler that gains another kind of wait leaves that list, and `scripts/test-run-ceiling.js` drives every marked tool to hold it) or its own upstream timeout fits, and logs why for each. A handler that comes back only after its ceiling is answered 504 and never settled, whatever it returned; also left out: missing, no handler, identity-bound, lasting-effect, third-party-paying, long-running, binary, and a tool whose published example answer (`discovery.output.example`, measured as delivered) is over `REFERRAL_MAX_ANSWER_BYTES`.
  **The claim.** Released only while nothing ran (an input or verify refusal, a store that did not answer). Once the handler has started the authorization is spent for running purposes whatever follows: held to `validBefore`.
  **Paid means routed to us** (`proveReceipt`, `src/referral-proof.js`). The buyer's authorization names only the split contract, which pays whichever merchant its caller names, so money reaching the contract is not yet ours. One receipt must show all of: this authorization's AuthorizationUsed log followed directly (next log index) by a USDC Transfer from the payer into the contract of at least the amount, in a successful transaction with the hash asked about; and, before the next authorization in that transaction, the contract's routed-payment event (`PaymentRouted(uint256,uint256,uint256,address,uint256,bytes32,uint256,uint256,uint256,uint256,uint256,uint256)`: three indexed ids, then buyer wallet, merchant id, product id, gross amount, four split legs, merchant amount) naming this buyer, this gross and `REFERRAL_MERCHANT_ID`, with a USDC Transfer from the contract to `REFERRAL_PAYOUT_ADDRESS` of the merchant amount the event states, an amount above zero, in a transaction whose receipt `to` is the contract. **The size of the merchant amount does not decide it**: the buyer paid the whole amount and the contract routed it to us, so a share under the minimum net (`referralMinNet`: the gross less the commission and fee total rounded UP plus one unit for each further split leg) is still paid, and is this server's own configuration drift (below). The proof states the merchant amount it read (`net`) and whether the contract's event names our merchant id whatever else fails (`routedToUs`). **The product is bound per slug** when `REFERRAL_PRODUCT_IDS` names it: the routed event's product id (data word 2) must equal the slug's, else the receipt is `unknown` and routed to us (held for the operator, attention; never booked or delivered as that slug's sale); a slug with no id configured is not bound, and the operator's word lists such slugs (`noProductId`). The event's three indexed ids are not read. The refund path does not bind the product. Nothing stands in for the event: a payout transfer with no decodable event is `unknown`. Routed to another merchant is `unpaid`. **A shape not recognized is `unknown`** (no event, our event without its payout or under the expected net, an event of another shape, buyer or gross, a transaction sent to another contract): never paid and never unpaid. The rule is pinned to a settlement in the rail's shape (test wallets, ids, amounts), `scripts/fixtures/referral-receipt-base.json` (the event's data words by position: 0 buyer, 1 merchant id, 2 product id, 3 gross, 4 to 7 split legs, 8 merchant amount; the event is the last log, after the payout): the suite proves it and refuses each single-field tamper, so a change to the rule is made against that file.
  **Settlement.** A JSON answer only (a stream, bytes or an answer that cannot be serialized is a 500, not settled). **An answer over `REFERRAL_MAX_ANSWER_BYTES`** (64000: the network passes on "up to 64 KB" of a response, read as 64,000 bytes so no reading of it leaves an answer settled and cut short), of any size, measured as the body that would go out (the tool's JSON with the settle transaction beside it, `referralDeliveredBytesOf` from the byte length the serialization gave), is answered 413 `answer_too_large` BEFORE the settlement: nothing is sent to `/settle`, no entry is written, and the body names both sizes, says this server did not settle the payment (never "nothing was charged": what the marketplace charges is not ours to state) and names the tool's own input fields (`narrowWith`, from its input schema) that narrow a request; the run is counted (`answerTooLarge`), the authorization is spent for running purposes like any run, and it counts in the payer's and the address's own unsettled-run figures (`REFERRAL_UNSETTLED_MAX` then answers 429 for that wallet) but, not being a payment that failed to settle, neither in the service-wide count of payers (so not on the status word) nor toward the never-paid one-strike rule. When the run was the published example (an empty request) the gate records the slug and the status word reads attention (`<slug>: published example answer exceeds the marketplace bound`) until a restart, an example run of the slug that fits, or the operator's `{"action":"clear-example","slug","note"}` (the mark is this process's own record, not in the book: a restart clears it and the word reads ok until the next empty request on the slug sets it again, so an issue that closed on a restart is not proof the example was fixed): the boot check reads the TYPED example output, which can be smaller than a real answer, so a listed slug's published example INPUT is chosen to answer well under the bound. No answer is ever cut to fit. **The CDN window.** A request through the CDN proxy carries the deadline its first byte must meet (`req.cdnSyncDeadlineMs`, `src/cdn-sync-window.js`); the gate answers `REFERRAL_CDN_MARGIN_MS` (3 s) before it: the `/settle` wait of that request is `referralSettleWaitMs` (the configured `REFERRAL_SETTLE_MS`, default 60000, cut to what the request has left after its verify, run and intent write, less the margin and the receipt wait), and the receipt wait and every chain read after it end inside what is left. A wait cut under the facilitator's 55 s ends as any settle with no answer: in doubt, read from the chain, the answer kept, never delivered unpaid, and a payment that lands undelivered is owed back by the existing path. With the CDN in front, a slow run's settle wait is clipped to what the answer window has left (45 s on the default settings, under the 55 s the facilitator's settle may take): a settle answered after the clipped wait is covered by the in-doubt path (read from the chain, the answer kept for the same payment sent again), so the defaults start with no warning. The boot warning (`referralTimingWarnings`) names two cases: `REFERRAL_SETTLE_MS` under 55 s, and, with the proxy on, configured verify, handler, store and receipt budgets that leave a slow run's `/settle` LESS than the defaults leave. A buyer gone before settlement is not settled while the run holds a hang-up forgiveness ticket: the direct routes' rule on budgets of this gate's OWN (per payer, per address, route-wide; abandoned records kept in the book), so referral traffic never changes a direct buyer's outcome; without a ticket the payment is settled and the answer kept. **A buyer gone during the settle call** spends its ticket too (unlike the direct routes, where it is returned: here a refund repays the gross and only the net was received), and the open entry carries the hang-up from that moment, whatever the outcome reads yet: `settle in flight` for one inside the budget, the spent-budget reason (`payer budget`, `ip budget`, `global budget`) for a repeat, so a payment that lands later is owed back as a hang-up and the refund run holds the repeat. The intent (with the head read before `/verify`, `fromBlock`) is written to the book BEFORE `/settle`; with no intent stored `/settle` is not called (503, answer kept). One `/settle` is in flight per authorization. The facilitator's `success` is checked against the receipt rule before delivery, the read retried for `REFERRAL_RECEIPT_WAIT_MS`, and the receipt has THREE readings. **Proven**: delivered and booked. **Not readable yet** (no receipt): delivered and booked as `unconfirmed` only while fewer than `REFERRAL_UNCONFIRMED_MAX` unconfirmed entries are open, else the answer is held as in doubt (the buyer's re-send gets it once proven); the sweep confirms it, or after 3 minutes with still no receipt flags it (attention until resolved). **Read in full and not a proof of this sale**: never delivered, never booked, never counted as unconfirmed. Contradicted (`unpaid`) KEEPS a `contradicted` entry until an operator resolves it. A receipt that names ANOTHER PRODUCT than the slug's has a verdict of its own: the slug stops at once (503 `rate_under_review` before the handler; the word names both ids, `product id differs: configured X, receipt Y`; never a route-wide fault), the buyer is answered 409 `settled_for_another_product` and the gross is written as owed (wire `referral`: the money did reach this merchant), and it ends when the configured id matches or an operator clears it (`clear-short`). Any other shape (no payout to our wallet, another buyer or gross, no event or one of another shape, a transaction sent to another contract) is held in doubt as `unproven` for the operator, with a reason of its own on the word. **An unproven success that moved money is owed back and never closed by itself**: the receipt shows the buyer's own transfer into the split contract, so the gross is written as owed at once (`oweUnproven`: wire `referral-operator`, proven by that transfer under the payment's nonce; no sale is booked; once), the buyer is answered 409 `settlement_unproven_refund_owed`, and the entry STAYS open (in doubt, `debtAt`) until an operator resolves it; the sweep finds the same for an in-doubt entry whose receipt it reads that way. Such entries hold no payer of their own; once they stand from three payers the route holds and stays held: a payer that has never paid here is not a probe, only a payer with a paid sale on the books probes, and the hold ends on a receipt-proven sale or by the operator. An unconfirmed entry whose receipt then reads this way becomes `unproven` too, never the route-wide flag. A definite refusal of a payment never in doubt answers 402 with its reason. **Our own fault** is only the facilitator refusing this server's signature (a 401, the documented merchant-signature reason) or a request this server could not sign: after `REFERRAL_OWN_FAULT_MAX` in a row every paid call is answered 503 before the handler for `REFERRAL_OWN_FAULT_COOLDOWN_MS`, then ONE call at a time probes until the facilitator accepts a request, and the hold ends by itself when no refusal of our signature has arrived for the cool-down plus the time one probe can take (verify, deadline, settle and 5 s), counted from the last refusal: a probe that ends with no verdict on our signature (the deadline, a tool error, a hang-up, a payment `/verify` refused) neither ends the hold nor keeps it, so who takes the probe slot never decides how long other buyers wait, and a fault that is still there starts it again after `REFERRAL_OWN_FAULT_MAX` more refusals. The status word names the hold for as long as it is on (and the refusal for fifteen minutes after the last one); a call held beside a probe is told to retry no later than the hold can last. A 400, a lookup the facilitator could not make and a contradicted success never count, so no buyer can close the route. Anything else (no answer, a 5xx, an intermediary's 4xx, no transaction, pending, another payer named, any "already used" refusal) is decided by the chain (`chainVerdict`): the AuthorizationUsed log is searched page by page from `fromBlock` to the head over the configured Base RPCs then public ones; paid (the rule above) is delivered and booked; a cancel, or a transaction that used the nonce without routing it to us, is `unpaid` (never delivered, never booked, the entry closed, counted in the payer's lane, 402 `authorization_used_unpaid`); a spent nonce whose log is not found is unknown while the authorization lives, and closed as not paid once it has expired AND a complete search from the recorded head found neither log. **A spent nonce whose transaction WAS found** and whose receipt, read in full, is not a shape the rule recognizes is counted by the sweep; once the authorization can no longer be sent and it has been read so `REFERRAL_UNRECOGNIZED_READS` times, the entry is closed to an operator record (`closedUnrecognized`: the transaction, an error line, the word at attention for a day), with no sale booked and no refund written; a receipt that cannot be read is never counted, and one that proves the payment is booked the moment it is read. **A receipt whose routed event names OUR merchant id is never counted or closed** (`routedToUs`: a payout address or an amount that differs from this server's settings): the entry stays open, the word reads attention, and an operator's `refund` works on it. **The operator's proof** for `refund` is the full rule or, where the rule does not recognize what the contract did (an event of another shape, a payout address that differs), a receipt read in full that shows this authorization's own transfer of the amount into the split contract: proof the buyer paid, which is what a refund needs, not proof this merchant was paid, so no sale is booked. Such a row is written on the wire `referral-operator`, which the refund run proves by that same transfer (`src/payment-verify.js`); a payment routed to another merchant, or a receipt that cannot be read, is refused. A second `refund` on the same entry writes no second debt and no second hand record. A close is recoverable: `{"action":"reopen","key","note"}` puts a `closedUnrecognized` record back as an open entry that is never closed by itself again (`noAutoClose`), where the three outcomes work. An entry that was ever in doubt otherwise stays until the chain settles it or an operator resolves it by hand (`POST /__operator/referral.json {"action":"resolve","key","note","outcome"}`): `refund` writes the refund debt through the automatic path's own writer (behind the receipt proof read then, never with the delivered mark, at the gross, once) and leaves the `refund-owed` mark, and with no proof writes nothing and leaves the entry; `delivered` and `dismissed` write none and remove it; a `charged-undelivered` entry needs the outcome named, any other reads `dismissed` without one; each is recorded with the outcome, the note and whether a debt was written. **A rate above the commission map** (the contract takes more than `REFERRAL_COMMISSION_BPS` holds): the call is paid, the answer delivered, the sale booked at the amount received; no unconfirmed slot, no hold on the payer, no 402. The gate records it per slug in the book (`short`, once per transaction) and the word reads attention from the first such sale with a reason naming the slug and both amounts (`expected at least X, received Y`), until the map admits the amount (a restart with the corrected map; the sweep then drops the record) or an operator clears it (`{"action":"clear-short","slug","note"}`, recorded). The record is written whenever the net becomes known, whatever the ledger correction returns. **The stop.** A sale under the slug's STOP floor (the share of the price `REFERRAL_MIN_NET_BPS` sets for it; unset, for a model-backed tool the share of the price its upstream cost is kept within, read from `MARGIN` in `src/tools/llm-gateway-kit.js` and passed to the gate as `modelNetFloorBps`, 7000 bps today, and for any other tool half the expected net) counts toward the slug's stop: ONE such sale for a tool the catalog marks `modelBacked`, `REFERRAL_SHORT_NET_MAX` for any other; then 503 `rate_under_review` at admission (before the claim and `/verify`), again once the claim is held and again before the handler starts, nothing charged, other slugs served. It holds from the moment the short sale is seen (this process's own count runs ahead of the book's write; a slug held by that count alone still reads attention with a reason, and `clear-short` clears it) and ends when the last amount is no longer under the floor as the maps stand (a map corrected even in part) or an operator clears it. **A reservation**: until one sale on a slug has arrived at or above its floor in this process, the calls in flight on it and the sales it has charged together stay within its bound (one, or three), so a burst is not served under the floor before a receipt is read, however its calls are spaced (a charged call keeps its place until the slug is proven or an operator clears it; `coldSold` in the gate's stats); **Before a model-backed slug is listed on the network, one purchase is made on it from our own wallet, so the slug is proven before the first outside buyer arrives**; the record survives deploys and has no age (it ends only with a changed setting, the slug's own stop or `clear-short`). "Proven" survives a restart: the book keeps one small record per slug (`proven`, at most 500) with a fingerprint of what the proof was judged against (the slug's commission and the fee, its stop floor, its product id, the merchant id, the pay-to contract and the payout wallet), so a process that starts with the same settings reads the slug as warm, any change to one of them makes it cold again, and so do the slug's own stop and an operator's `clear-short` (a build that does not know the field ignores it and writes the document back without it: the slugs are cold once); the place is taken only once `/verify` has accepted the payment and is given back when that call ends with no charge, however it ends (a settle refused or in doubt, a handler error, a timeout, a hang-up), so a payment that verifies and then fails holds a cold slug for its own run only, at the cost of one handler run, bounded per payer by the unsettled-run lane (a credential that does not verify never holds a cold slug), and a payer with a paid sale on the books (a paying rail, or this gate's own rail: `payerHasPrivateRailSale`) is not held to it; a slug proven earlier in the process whose on-chain rate then rises can still serve the calls already running when the first short receipt is read (at most `REFERRAL_MAX_INFLIGHT` less one), since a run that has started cannot be recalled. **The hold for a book that is wrong** (`bookFault`): while an entry is `contradicted`, or `unconfirmed` and flagged, a NEW payment is answered 503 `settlement_under_review` after the local checks and before the screen, the claim, `/verify` and the handler (nothing run, nothing charged; a re-send of a payment already run is answered as always). Scope: **the entry's own payer only** for every contradicted settle success (routed to another merchant, a reverted or another transaction, an answer that went out on a success the chain later denies, an entry with no scope recorded): an authorization names the split contract and no merchant, so its signer can present it elsewhere, cancel it or spend it, and nothing a payment can produce may close the route for others. The route also holds once contradicted successes that MOVED money (the buyer's transfer reached the contract and was routed elsewhere: a wrong merchant id setting looks like this) stand open from `REFERRAL_CONTRADICTED_PAYERS` (3) distinct payers inside one unsettled-run window with NO settle proven paid since; one payer with any number of payments never reaches it, and one that moved no money never counts. **That hold probes and heals itself** (`routeGate`): ONE payment at a time goes through as the probe; a probe whose receipt proves paid ends the hold (contradictions are counted only since the last proven sale, so the open entries stop counting); a probe contradicted again keeps it and starts `REFERRAL_OWN_FAULT_COOLDOWN_MS` before a payer that has never paid here may probe again, while a payer with a paid sale on the books probes at any time. A wrong setting therefore charges about one new buyer a cool-down, not every buyer; an outside party must itself be every probe to keep the route closed (one contradicted payment a cool-down, and it still cannot keep out a returning buyer, whose probe reopens the route). It also ends when the entries resolve. **Every payer** otherwise only for two facts no payment can cause: an unconfirmed entry flagged because the receipt of a transaction the facilitator called successful still cannot be read or recognized after 3 minutes (the buyer signs an authorization and nothing else; the cause is this server's settings or chain reads, or the contract's event shape), and a payment already BOOKED on a proving receipt whose receipt no longer proves it (`scope: "route"`, written by the debt writer; only the chain or its readers changing their answer for one hash does that). It ends when the entry resolves (the sweep confirms it, or an operator resolves it).
  **Kept answers and refunds.** A tool's answer is kept for a re-send for `IDEM_TTL_MS` (10 minutes, the privacy page's bound for a paid answer kept against its payment), never past `validBefore` plus 15 minutes, in memory and at rest alike (`src/referral-answers.js`: one FILE each on this process's disk, never a database row, since the nightly backup copies those; the directory name is one the file backup leaves out; at most 256 KB each and 32 MB in all; dropped on delivery, refusal, an unpaid or expired outcome; a restart loses them, one replica serves the route). **A kept answer is bound to its call** (`referralCallDigestOf`: method, path, query as sent, the JSON body through `bodyDigestOf` from `src/body-digest.js`, the digest the direct routes' idempotency binds to, a text or byte body hashed as sent, and whether the empty request ran the example), in memory and at rest (the hash, never the body): every field of a settled authorization and its signature is public in the settlement transaction, so the header proves nothing about who asks. A re-send of the payment with another call is answered 409 `consumed`, as a mismatched signature is, before any chain read, settle, delivered mark or close, so the entry stays the buyer's and an undelivered one is still owed back by the sweep; an answer at rest with no call recorded is served to no request and left to the sweep. Not bound: the client address or connection (a buyer's re-send may come from another) and an Idempotency-Key (an intermediary may set one per request); an input someone can guess, the empty request included, is the residual reach (`resendOtherCall` counts the refusals). A re-send of the same PAYMENT-SIGNATURE for the same call never runs the handler again: proven paid returns the answer with its transaction and books the sale once; unused and still valid makes one more settle attempt (at most two after the first); expired unused answers 402 `authorization_expired_unused`. **The delivered mark** is written to the book before any answer byte goes out; an entry that carries it is never read as undelivered, and a closing write that fails is retried and then left to the sweep (which closes it, never refunds it). **How much went out.** One `res.end` of the whole body reads as finished whatever the buyer read (measured: 5 MB to a client that read nothing and reset ends `writableFinished`), so the body goes out in 16 KB pieces (`REFERRAL_SEND_CHUNK_BYTES`, `sendCounted`), the next only once the last one's write callback confirms the socket took it; the pump is not awaited, so a slow reader never holds a run slot. **Nothing may sit between that send and the socket**: `compression()` leaves `/ref/` alone while the gate is mounted (a compressor drops the write callback; a new response-wrapping middleware mounted before the gate needs the same exemption). **Bounded**: a piece not confirmed within `REFERRAL_SEND_IDLE_MS`, or a send still going after `REFERRAL_SEND_MAX_MS`, is ended by destroying the response and read by the bytes rule, so a dropped callback or a reader that stopped never waits forever. **One send in flight per payment**: a re-send meanwhile is answered 409 `inflight`. The delivered mark carries `sendingUntil` (the send's bound plus a margin): the sweep, the unconfirmed check and the debt writer leave an entry alone until its send has ended or that time has passed. At the close (`sentOutcome`): every byte confirmed is delivered; nothing handed to the socket is not served (the mark is taken back, the answer kept for a re-send, the gross owed back if it is never delivered); anything between is **partly served** (the buyer may hold most of it: the mark is taken back, the answer stays for a re-send, and the entry is marked `partial` with the bytes handed over, the most the buyer can hold). A piece in flight can reach the buyer before its confirmation (measured: a client had read about 64 KB more than was confirmed), which is why the bound is the bytes handed over; and an answer the kernel takes whole reads delivered whatever the client read (measured on loopback: up to about 2 MB unread), where the kept answer still serves a re-send. **A refund debt** is written only when all hold at that moment: the entry is `charged-undelivered` without the delivered mark; no answer is still deliverable; the receipt proves, read again, that the payment was routed to us (unreadable waits, contradicted is flagged); and no row stands for that transaction and payer on this wire. The row (`src/refund-ledger.js`) is at the GROSS amount, wire `referral`, network `eip155:8453`, with the fields a direct hang-up debt carries (`httpStatus` 499 and `hangupReason`: a hang-up past a spent forgiveness budget is held by the refund run's repeat hang-up rule, as on the direct routes; a `partial` entry's debt carries `REFERRAL_PARTIAL_HOLD_REASON`, one of the reasons that run holds, with the byte counts in its note, so it is never repaid without a review), so `refundsOwed` pages and `scripts/refund-run.js` repays it once `src/payment-verify.js` proves the same receipt rule (`refund.yml` passes `REFERRAL_PAY_TO`, `REFERRAL_MERCHANT_ID`, `REFERRAL_PAYOUT_ADDRESS` from repository variables). The refund run's per-refund cap is below the price of the dearest tools: such a debt waits for a run with a raised cap. The entry becomes a `refund-owed` mark until the authorization expires, so a re-send is told 409 `answer_unavailable_refund_owed` and nothing runs twice.
  **The book.** State document `referral-settlements` (a database row, else a file); one payer holds at most `PER_PAYER_MAX` open entries (its own share: refused past it, other payers served); at capacity the oldest in-doubt entry whose authorization has expired is retired to an operator record (`retiredAtCapacity`, error line, the status word reads attention for a day), and a charged, owed or still-sendable entry is never retired; an entry whose receipt is not recognized is closed to its sibling record (`closedUnrecognized`, above). A leased sweep (`referral-settle-sweep`) reads the open entries, least recently read first, a bounded number a pass (`.claude/rules/ops.md`). Operator view: `/__operator/referral.json` (the word's reasons, counters, open settlements, hand resolutions, both closed records; never an answer or a signed payment). **Status word** `referralSettlement` on `/api/gateway-status` (only while mounted; `ok` / `attention`): attention while an entry is in doubt, charged and undelivered, unconfirmed or an intent past 15 minutes; a contradicted or flagged entry is open; our own signature was refused in the last 15 minutes; `/verify` or `/settle` left two or more calls in a row unanswered, the first 10 minutes ago or more; an intent could not be stored in the last 15 minutes; the book is full; an open entry's receipt was routed to this merchant and is not accepted by the rule; a slug's sales arrive under the map's expected net; contradicted successes stand from three or more payers; or an entry was retired at capacity or closed as unrecognized in the last day. The status Worker and `heartbeat.yml` page on attention under one issue that ok closes.
  **Booking and isolation.** One sale per settled authorization on the rail `referral`, at the net amount (the merchant amount the proving receipt shows; a success booked before its receipt can be read is booked at the computed gross less the slug's commission and the fee, and CORRECTED at confirmation: `amendPrivateRailSaleNet` updates that payer's one row under the transaction in place, private rails only, never above its quoted gross, so no reader sees two rows and two payments settled in one transaction never rewrite each other; ONE PAYMENT, ONE ROW: each booked payment leaves a mark in the book (`sold`, by authorization key, kept an hour, at most 2000), which outlives its entry and the process; the rows the ledger holds for a payer and slug under a transaction (`privateRailSaleCount`) are weighed against the other payments of that payer marked there, so two payments of one payer in one transaction are two rows, across a restart too; a correction names its payment's gross as well (`quote_usd`), so it never rewrites a sibling row. ONE PAYMENT, ONE REFUND ROW: a referral refund row's evidence is the transaction and the authorization's nonce (`referralRefundEvidence`, `<tx>#<nonce>`; `src/payment-verify.js` reads the pair and proves that nonce), so two refunds in one transaction are two rows; the gross is `quote_usd`), only with the transaction that paid. `referral` is a private rail (`src/paid-rails.js`): never in `PAYING_RAILS` (the allowance, the paid-sale test, the settle reconciliation against the chain, the attest and feedback lookups and the metered proof feed never read it), but in `COUNTED_RAILS`: every sales figure (the summary and `/api/sales`, rankings, the bestsellers feed, the per-network split, the scorecard, cohorts) counts each row once, as an outside sale under its slug, at the GROSS (`SALE_AMOUNT_SQL`; a summed net beside a public list price gives the commission away), and names the rail `marketplace` (`publicRailName`); the one net reader is the operator's margin view (`/* net-received */`). Every SELECT there names its rails and a counted sum its amount (the suite reads them). The booking (`recordReferralSale`, server.js) also counts one paid call on Base in the served-call counters (`/api/stats`) and sends `payment_settled` (`rail: referral`, at the gross); the tool-call log and the failure monitor stay the direct routes'. On chain the split contract's payout to our wallet is counted once by the revenue ledger; the buyer figures attribute it to the payer booked under that transaction (`REFERRAL_PAY_TO`, never a buyer itself; our own row is left out). The live view draws it as a payment to us when `LIVE_REFERRAL_ROUTERS` (comma list, none by default) names the contract. `/api/sales` says which figure is which: `totals.revenueBasis` (`marketplace: "buyer price"`) and `totals.revenueNote` (revenueUsd at the buyer's price; the on-chain figures at the payout received; no rate or figure). The scorecard counts a marketplace sale but never takes its transaction as a published sample. Shown to the buyer's own receipts and usage at the gross. The operator's reconciliation (`GET /__operator/referral-reconciliation.json?days=`, default 30, at most 90; `src/referral-reconcile.js`) sets per tool the 200s served on the copy (a daily tally in the stats store) against the sales booked (gross and net) and the book's open entries and sold marks. A run is marked for the settle breaker's other lane (`settleBreakerOtherLane`). **The service-wide rule on the run slots**: while `REFERRAL_UNSETTLED_GLOBAL_MAX` distinct payers have unsettled runs in the window, the word reads attention and payers with no paid sale on the books share a quarter of the run slots (`REFERRAL_MAX_INFLIGHT` / 4, at least one; 6 of 24 by default; past it a new payer is answered 503 `busy` at once, nothing run), so a stream of payments that run a tool and do not settle cannot take every slot; a payer with a paid sale (a paying rail, or this gate's rail) is never refused by it. **The lane** mirrors the direct settle breaker on the gate's own counts: unsettled outcomes (a settle refused for the payment, a nonce spent without paying, a settle in doubt until proven paid; NOT a run that ended at this route's own deadline) per signed payer refuse it at `REFERRAL_UNSETTLED_MAX` when they are over half its outcomes, or at `REFERRAL_UNSETTLED_HARD_MAX` whatever it settled; with `REFERRAL_UNSETTLED_GLOBAL_MAX` distinct failing payers a never-paid wallet (no settled outcome, no paid sale) is held at one; a client address (an IPv6 /64 as one) is counted at 4 x the payer's figures (`REFERRAL_ADDRESS_FACTOR`) and refuses only a payer with an unsettled outcome of its own; Retry-After is when the oldest unsettled outcome leaves the window. A settled call earns its client address the paid-quote trust window (`scripts/test-referral-gate.js`).
  **What a buyer is told.** Every answer says what is known of the payment, never more. A debt recorded for the buyer answers 409 with `transaction` and `refundStatusUrl` (the free lookup, `GET /api/refunds?tx=`), in the words "recorded as owed to the paying wallet ... repaid on Base after the payment is reviewed" (never an unconditional "will be repaid": hang-up and partial debts are held by the refund run). A refund row is keyed `<tx>#<authorization nonce>` (`referralRefundEvidence`), one per payment, and a row keyed by the transaction alone covers the same payer's keyed row and the reverse (`referralRefundWriter`: one payable row a payment); the automatic unproven refund and the operator's refund of a payment routed elsewhere carry status 499 and the reason the refund run holds, and a note that says "held for review": the refund run lists such rows in their own bucket with why, and releases them only by the refund workflow's `include_review_holds` input (`REFUND_INCLUDE_REVIEW_HOLDS=true`; the repeat hang-up switch does not); every reader of the evidence key takes that shape: the lookup lists every refund of a transaction and leads with the one furthest from repaid (`refundsByTransaction`, `src/refund-lookup.js`), the refund run's proof reads the nonce (`src/payment-verify.js`), its memo and the payer's own listing name the transaction (`evidenceTx`). A settle success whose receipt shows the buyer's transfer routed to ANOTHER merchant answers 409 `settled_to_another_merchant` with the transaction (settled elsewhere, not received here, nothing delivered; never "sign a new authorization"), is kept as contradicted, and an operator's `refund` on that kept entry records the debt on the wire `referral-operator` with the reason (the first `refund` on an entry not yet contradicted writes nothing and flags it). A settle the facilitator refuses is its word only: with the chain reading the authorization unused the entry is kept as `refused` (it pages nobody, holds nobody, does not count toward the payer's share, counts as room, and is the first dropped at capacity; a dropped one leaves a small record, `droppedRefused`, at most 2000 of them, that the sweep reads until a verdict, so a payment that lands late is written back as charged and undelivered. The sweep reads at most 25 records a pass (1,500 an hour), earliest expiry first (among records already expired, the least recently read first), and no read starts after the pass's one wall budget for all its chain reads (`SWEEP_CHAIN_BUDGET_MS`, 40 s: entries charged already are handed on before any read, then in-doubt and intent entries are read with a fifth of the pass's reads kept for refused ones, then dropped records, which keep the last fifth of the budget and of which at least one is read every pass). A record is forgotten on a verdict (spent without paying us, expired unused, or spent with nothing found by a complete search after expiry); one whose receipt, read in full, is no proof and shows the buyer's own transfer into the split contract or the routed event naming our merchant is NEVER given up: it is written back as an open entry in doubt naming the transaction and handed on as an open entry is (the gross owed for a buyer's transfer, held for the operator otherwise); any other read that reaches no verdict keeps it, and it is given up only when BOTH 5 reads after its expiry that the chain answered (the nonce unspent, or spent with its receipt read or its search complete) reached no verdict AND 6 hours have passed since that expiry: then one log line names it (slug, short payer, nonce prefix, amount, and the transaction its last read named), it is counted (`unresolved`, as is an expired record pushed out at the cap), and a notice is recorded that raises the status word for a day, until an operator acknowledges it (`acknowledge` "dropped"); a record pushed out before its expiry is logged, counted (`evictedEarly`) and raises the same notice) until the sweep reads it expired unused (closed) or finds the payment (then charged, undelivered: delivered on a re-send, else owed back); while the chain cannot be read it is in doubt. A payment proven paid always has an entry: `markPaid` writes one again where it was closed. The buyer text is "no charge is recorded; if one lands it is owed".
  **An empty request** (no query; no body or `{}`) runs the tool's published example at the example's price: the 402 for it carries `emptyRequest: { note, input }`, a field of this server's own beside `accepts` and `extensions` (the network's readiness check reads `accepts[0]` and the echoed token, both unchanged). **A tool priced per request may declare its smallest request** (`discovery.startingInput`, read by `bareInputOf`; the bundles declare one unit, `src/tools/bundle-kit.js`): an empty request then runs THAT at the tool's list price, the price a listing shows, where the published example (several units) would be quoted several times it; the note says so. The buyer's own request is quoted by the same quote function the direct route uses, settled exactly (`exact`, never `upto`). Boot refuses a slug whose starting input is not quoted at its list price or names this host; a flat-priced tool's starting input is not read. A per-request tool with no input that quotes its list price (the speech tiers, whose floor is the price of no text) keeps the example's quote.
  **No pointer home, and price parity (boot checks, `referralIneligibility`).** A slug is refused at boot, with the reason logged, when its published example, example output or input schema text names this server's host (`namesOwnHost`; the base URL's host and the canonical one), since an empty request runs that example and a refused input quotes it; and when the public route gives the same call for less than its listed price by a path `/ref` lacks (`referralCheaperDirect`, server.js): proof of work or the trial parameter (the pure-CPU set, `isComputePayable`), the first-call allowance while it is on (`allowanceRouteRefusal`), or a buyer's own upstream key (`upstreamKeyListed`, `src/upstream-key.js`: a tool that takes one is refused under `/ref` whatever its resale terms, and while `REFERRAL_SLUGS` names it the public route takes no key for it either, so naming one there sells it on neither). No slug is exempt by default; an operator may name some in `REFERRAL_PARITY_GRANDFATHERED` (each is then served and named in a warning at every boot). A LISTED slug that is not served, for any boot reason, is a reason on the status word for as long as it is listed (its `/ref` route is a 404 for every buyer sent to it). Refusal bodies drop every field whose text names this host or one of its paths (`scrub`: the expected-input descriptions, an example), and the unpaid-quote 429 on `/ref` names no page; the suite walks every served slug's 402, unpaid and paid invalid input for such a pointer. The refund lookup URL in an owed-back answer is the one exception. The rule that nothing a `/ref` route answers points a buyer at this server's own surfaces covers the route's answers only; the marketplace listing's own public-endpoint field may name the direct route that serves the same call at the same price.
  **Two processes on one book.** An answer is delivered or owed back, never both, and the store decides: the delivered mark is a conditional write that refuses an entry already recorded as owed (`resolve(..., { unless })`), and a debt is CLAIMED on the entry as the store has it (`debtPendingAt`, 60 s) before its row is written, refused for an entry that is delivered, sending or in a request's hands (`inCallUntil`, set when a request records the charge). The sweep leaves such entries to their request. An entry that keeps the delivered mark past its send bound in a process that did not send it (the sender ended first) gets a debt at the gross with the reason the refund run holds for review (`oweUnconfirmedSend`), behind the receipt, once; where this process sent it, it is closed as served.
  **The store.** Book changes queue per process and the ones waiting are written together (one read, one write; compare-and-swap arbitrates between processes only). An intent write is given up at `REFERRAL_STORE_WRITE_MS` (3 s): 503, nothing settled. THE STORE RULE (`storeHold`, `src/referral-gate.js`), one rule: (1) a sliding window (`REFERRAL_STORE_WINDOW_MS`, 5 minutes) holds the failures of intent writes, a failure being a write the store refused or one that missed its deadline (a late write that later stands is still late), counted once per write however many intents it carried; (2) two or more failures in the window hold paid calls, 503 `settlement_store_down` BEFORE anything is claimed or run, whatever was stored in between: a stored intent erases nothing, failures leave only by aging out; (3) one failure alone is followed at once by one small write, and when that stands nobody is held; (4) a hold lasts its cool-down (`REFERRAL_STORE_COOLDOWN_MS`, 15 s) and ends only when the cool-down has passed AND a probe stands (one small write, or two in a row while the window still holds two or more failures, so a store that takes every other write does not pass it); a failed probe starts the hold again; each hold entered while the window holds two or more failures doubles the cool-down, up to `REFERRAL_STORE_COOLDOWN_MAX_MS` (10 minutes), and it is the default again once the window holds no failure and no hold is active (a later incident never starts from where an earlier one ended); (5) the word reads attention while a hold is active, while the window holds two or more failures, and while it holds any late write; one refused write the store recovers from stays ok; (6) a full book or the payer's own share refusing an intent is not a store failure; the sweep makes the probe too, so a hold ends with no traffic; there is no timer. A store that refuses every other write gives away two tool runs per window.
  **Service-wide unsettled runs, the cost.** Payers whose runs do not settle are counted for 15 minutes; `REFERRAL_UNSETTLED_GLOBAL_MAX` (12) of them raise attention ("unsettled runs came from N payers ...") and limit payers with no paid sale to a quarter of the run slots. Each such payer's run is one unpaid tool run, so the rule is reached only by that many of them in a window; a payer with a paid sale is never refused by it. **Oversized answers from one address.** A 413 is an unpaid tool run, and a payer is never refused for other wallets' runs, so one client address rotating fresh wallets is refused by nothing here: the gate counts 413 runs per client address (the gate's address key, an IPv6 /64 as one) in the unsettled-run window, and `REFERRAL_OVERSIZE_ALERT` (30) of them from one address raise attention ("oversized answers from one address", the first characters of the address on the operator view only) for as long as the count stays at or above it. An alarm only: no call is refused for it.
- **CASHCAT on Robinhood Chain (off unless `ROBINHOOD_CASHCAT_ACCEPT=on`):** `src/cashcat-accept.js`,
  `src/cashcat-quote.js`, `src/robinhood-cashcat-routing.js`, the Permit2 path of `src/robinhood-relayer.js`.
  **Boot gate** (`cashcatBootGate`, refusal logged with its reason, USDG unchanged): Robinhood offered,
  our relayer on (`ROBINHOOD_RELAYER_KEY`), code at Permit2, the x402 exact Permit2 proxy and the token,
  the proxy's `PERMIT2()` canonical, the token's decimals 18. **The accept** is LAST in a route's accepts
  (after every USDG and USDC accept, so a stock client and the refund run's first-accept read keep USDG),
  `extra.assetTransferMethod` `permit2`, payTo the treasury, on flat routes only (never identity-bound,
  metered or priced per request, or a lasting-effect route), never withheld for a listing's room (its
  bytes are counted before the Gateway judgment; `acceptsWithheld` above). **The amount** is the USDG accept's
  own price on 4663 over CASHCAT's USD price, rounded UP in base units; the price is the lower of spot
  and the ten-minute TWAP of the deepest CASHCAT/USDG pool and of CASHCAT/WETH times WETH/USDG, each pool
  holding `ROBINHOOD_CASHCAT_MIN_POOL_USD` (5000) on its counter side, spot within
  `ROBINHOOD_CASHCAT_MAX_DRIFT` of TWAP, the two paths within `ROBINHOOD_CASHCAT_MAX_SPREAD`. Reads are
  on demand and never waited for (`ROBINHOOD_CASHCAT_QUOTE_REFRESH_SECONDS`, 60); a quote older than
  `ROBINHOOD_CASHCAT_QUOTE_MAX_AGE_SECONDS` (180), a failed read, a thin pool or a disagreement leaves
  the CASHCAT option out of that 402 (`installCashcatOptionFilter`): nobody is refused. **The paid
  request** is judged against OUR quotes, never the buyer's echo: the prices each 402 was built from are kept
  for `CASHCAT_QUOTE_TTL_SECONDS` (300), and a signed amount is honored as signed only when it is at least an
  amount this server quoted for the route inside that window and that quote is still worth (1 -
  `ROBINHOOD_CASHCAT_PRICE_MOVE_BPS`, 500) of the price at the price read now (overpaying is accepted; at or
  above the current conversion is always honored); anything else is a fresh x402 402 with nothing settled.
  The relayer's settle floor is the gas floor at the current quote less that tolerance. **Settlement:** our relayer verifies and settles a CASHCAT payment (`withCashcatRouting`;
  the listed facilitator never sees it, and no other settle fallback may take it), submitting only the
  proxy's `settle()` with the sale's token, owner, nonce and amount and the witness recipient our
  treasury, after reading the Permit2 nonce unused; success is a receipt carrying the token's Transfer
  of exactly that amount to the treasury. The settle-failure hook asks nobody else for a CASHCAT
  payment; a failure naming a transaction (the receipt wait ran out) is booked by the late-settlement
  hook with the USD price the request was sold at (`__cashcatUsd`), and its sweep owes a landed transfer
  at that price, never one read from the token amount (`src/non-dollar-assets.js`; no USD price: the
  entry stays for a person). **Books:** the sale's `price_usd` is the route's USD price on that chain
  (`paidPriceUsd` reads no Permit2 amount); the ledger's `asset` and `token_amount` columns (every x402
  sale, NULL on older rows, Tempo, card and credits) hold the token and its base units and are never
  read into a USD figure. A verify hint names no dollars for it. **Refunds:** `scripts/refund-run.js`
  proves a Robinhood row the USDG check cannot by the receipt's CASHCAT Transfer and, only with
  `REFUND_CASHCAT=on`, repays the exact units that transaction moved in CASHCAT from the refund wallet
  (which a person funds from the treasury: its key is never in the job), under the same caps on the
  row's USD price; off, the row is held unverified with that reason, never repaid in USDG.
  **Surfaces** name CASHCAT only while on: the 402, `/api/rails` (`alsoAccepts`), `/.well-known/x402`,
  `/llms.txt`, `/api/pricing` (`payment.otherAssetsByNetwork`), `/openapi.json` (`x-guidance`), and
  `/robinhood` and `/docs` (`cashcatBuyerSentence`: the floor and the count of routes whose live 402
  carries it, read from the paywall's own accept builder). `/revenue` shows Robinhood Chain's USDG and
  CASHCAT sub-rows (sales and dollars at sale, never a token amount; `publicChainAssetSplit`) whenever
  the breakdown splits that chain (accept on or a CASHCAT sale on the books).
  Suites: `scripts/test-cashcat-accept.js` (offline), `scripts/test-cashcat-paid.js` (paid boot, stub
  chain, a Permit2 payload signed by a random key with the installed client).
  **The paid canary's CASHCAT leg** (`scripts/canary-cashcat-leg.js`, after the USDG leg, same burner):
  pays the cheapest pure-code flat route `/api/pricing` lists at or above the server's CASHCAT floor and
  within `CASHCAT_LEG_ROUTE_MAX_USD` (`/api/hash` first when it qualifies; alone when pricing cannot be
  read), from its 402's example input; when that route's 402 has no CASHCAT accept while `cashcatQuote`
  reads ok it tries the next such route once (one payment a run either way) and names the route that
  paid; runs only when a live 402 carries the CASHCAT accept; prices it from the pools itself
  and refuses to sign above `CASHCAT_LEG_MAX_USD`; skips (nothing recorded, no page) when the burner is
  short of CASHCAT or of ETH for an approve, and that funding joins the low-water sweep (exit 4); approves
  the canonical Permit2 only, once, for `CASHCAT_APPROVE_PAYMENTS` payments at the quote, when the
  allowance is short; proves the Transfer to the `/.well-known/x402` treasury on chain; failures follow
  the USDG leg's rules (`scripts/test-canary-cashcat.js`).
- **Listing icon:** every 402 names `${BASE_URL}/favicon.png` (`BAZAAR_ICON_PATH`); a build before it has no such route, so a rollback serves the icon as a 404 until a build that has it deploys again: an icon fault is fixed forward.
- `WALLET_PAY_BUTTON` (`on`; anything else off): "Pay with your wallet" on tool pages (`src/wallet-pay.js` draws it, `assets/js/wallet-pay.js`
  runs it, `scripts/test-wallet-pay.js` drives it with a fake wallet). A browser wallet signs one EIP-3009 USDC transfer for the
  route's own 402 amount and the page sends the ordinary x402 request, so every gate applies as it does to an agent. One "Run it here" block
  near the top of the page: where the credits form stands (`src/credits-run.js`) the wallet button joins its row and reads its fields
  (`a402Form`), else the wallet's own form stands there. "Pay from" lists the route's rails in `WALLET_PAY_NETWORKS` (Base, Polygon,
  Arbitrum One, Monad, Celo: an EIP-3009 `exact` accept settled the way Base's is, signed under the token's chain-read domain,
  `src/evm-usdc-domain.js`) that the call's own 402 carries as a plain accept; never Robinhood Chain, Arc, Ink, BNB Chain, a Permit2, batched or
  channel accept, or a network that is not EVM. Only a wallet with the EVM interface is listed. The balance is read through the wallet
  on the network it is on (no other service is asked). The browser keeps the wallet's announced id, the network and the time of the last payment
  (`a402-wallet-last`, 90 days) so the next payment starts on them and goes straight to the wallet's approval. It is offered only where
  a resend of the same payment replays the first answer (not identity-bound, no lasting effect, no outside seller), never on a tool whose run
  budget is past `CDN_SYNC_MAX_SECONDS` (the CDN window refuses its paid call unless it runs as a job) and never on one with an input named
  like a secret (`secretField`). The page never signs a second payment while one has no known outcome: the signed payment and its input stay in
  the browser's own storage until the answer is read (24 hours for a charged call that failed, whose rerun is free; other tools' expired
  records are swept by any page with the button). Two tabs send one payment: after signing, the check, the record and the send run under one
  browser lock, and a mark of the last send stops an approval that was open meanwhile. No lock or no working storage: no wallet
  button, and a lock error refuses to send. After a charged failure the person can remove the record and pay anew. The page says an x402 call was
  paid or cost nothing only on this server's own word. Card is the first and primary button while credits are on sale, and never named to a refused region or wallet. No wallet
  library and no new policy source.
- **Earlier purchases in the revenue total:** `REVENUE_EARLIER_PURCHASES` (`src/inbound-external.js`; unset = none):
  transaction hashes, separated by commas, of outside purchases above the per-call ceiling that settled before the
  sales ledger began. Set on the host, never committed: a hash names its payer on chain.

## Sanctions: geo block and events store
- `SANCTIONS_GEO_BLOCK` (default on; `off` turns the block off, and /terms then names no refused region) and `SANCTIONS_GEO_COUNTRIES` (comma list of ISO alpha-2 codes replacing the default `CU,IR,KP`; to refuse one more country an operator names the defaults too, `CU,IR,KP,SY`). The occupied Ukraine regions (UA-43, UA-40, UA-14, UA-09) are refused only where Cloudflare sends region headers. An entry that is not two letters is dropped and the boot warns with its position, never its value (`warnGeoCountryLists`); the same boot warning names a program country the list leaves out (the list replaces the default, so nothing refuses that country then; no verdict changes), a two-letter entry no country carries (`UK`, `ZZ`), and a choice entry the list does not refuse. A listed country is one of three kinds (`refusedCountryKind`): a program country (`PROGRAM_COUNTRIES`: CU, IR, KP, a literal list that the default set is held inside by test); a country blocked by choice (`choiceCountries`: SY, whose program ended, cited in `src/sanctioned-regions.js`, plus `SANCTIONS_GEO_CHOICE_COUNTRIES`, unset = none more; a program country named there stays one): counted, never recorded as a reportable event, refused and returned at a credits or seller ad checkout (`sanctionedRegionTreatment` "refused"), named on /terms as a business choice; and any other added country: recorded exactly as IR is ("rejected" at a checkout) and named on /terms with no reason. An occupied region is read before the whole-country match, so with UA or RU on the list its refusal still carries the region code and is always recorded; a listed UA or RU whose deciding region header cannot be read (`regionUnreadable`) is refused as the whole country and recorded too, never counted as a choice. Only a paid refusal is ever recorded; an unpaid one is counted in memory. With a country outside the programs on the list, a credits refusal says `REGION_NOT_SERVED` in place of the sanctions sentence (`regionRefusedText`, `src/credits-sales.js`), except the answer for a held payment (stored outcome `blocked`, CU and KP only), which keeps the sanctions sentence; /privacy then says "we do not serve" in its personal-use sentences and names each recorded added country beside the sanctions record (`recordedAddedCountries`).
- A geo refusal comes before any payment is verified, so an x402 payment it refuses is counted only (the hour's aggregate row, no address). Only a Tempo push credential whose transfer to our payTo the chain shows becomes a `geo-payment` event naming the chain's sender; one per payer and nonce, at most `GEO_EVENTS_PER_CLIENT_DAY` (5) per client address a day; everything else is counted only. The log line names no location.
- A location header on a trusted CDN request that arrives twice (Node joins a repeat with ", "), as an array, or malformed proves no location (copies of one value read as that value; an absent header is not malformed; a subdivision header counts only where it can decide the verdict: the code in UA, the name in UA, RU or with no country). A paid request on it is answered 451 `location_unreadable` (charged false; a push credential's transfer not claimed), an unpaid one is served; neither is an event nor counted by country (`unreadableLocation` on the operator view). Off the CDN path nothing is read.
- `SANCTIONS_EVENTS_FILE`: the events store's JSON-lines file without a state database (default `agent402-sanctions-events.jsonl` under /data, else the temp directory); a new event is appended, a filed or pruned one rewrites the file. `SANCTIONS_EVENTS_RETENTION_YEARS` (default and minimum 10): an unfiled reportable event is never pruned.
- **What a sanctions event names:** a row carries an address only for a payment verified on its request (x402: the facilitator's verify answered isValid, the marker `src/verified-payment.js` keeps, and then only its verified payer; Tempo: the sender the relay or chain settled on after validation; a subscription: the payer its verified key authorization names; a settle-time compliance refusal; the router's own payouts and the refund run). Every refusal before verification (the strict /ref screen, a route with no price, Tempo before validation, the regional 451, a listed address that is not the verified payer) is refused exactly as before and counted in the hour's address-free `unproven-refusal` row. No local signature recovery is a basis for a row. Rows dedupe per (kind, address, route class, geo code) a day with an `attempts` count; changes are journaled before written (`src/sanctions-events.js`). A row another process filed takes no more attempts: the write reports it did not land on a live row, and the attempts or counts past the filed row open a new unfiled row (`follows` the filed id); a replayed copy does the same into a row whose id derives from the copy's. File mode is single-process.
- **Lightning proofs at the region block (held):** a Lightning proof (MPP `lightning`, x402 `lnbtc`, L402) is paid before the request, so the 451 cannot say nothing was charged. Its invoice is HELD (`src/lightning-hold.js`, `holdProof` in `src/lightning-rail.js`, `hold` in `src/lightning-invoices.js`): spent for nothing, outcome `held:region` or `held:location-unreadable`, never booked owed (the read-back skips it), its refund claim answers 409 `refund: "held"`, the status read says held, the operator send refuses it, and `scripts/refund-run.js` leaves it out of the plan (`LIGHTNING_HELD_HOLD`). Never repaid without a person's decision: `GET /__operator/lightning/held.json` lists them and a person decides each. The 451 waits at most `LIGHTNING_HOLD_WAIT_MS` for the hold; a proof of no invoice of ours holds nothing and says the invoice was not spent. The 451 and the record share one hold: a held invoice from a blocked region is a reportable `geo-payment` in the hour's aggregate row (reason `held-invoice`, rail `lightning`, a `dueBy`; no address), a proof whose invoice was not held stays an `unproven-refusal`. L402's `Authorization` counts as a payment there (an unreadable location refuses it).
- **Lightning refund claims (`offerProof`):** every forwarding node learns a payment's preimage, so `POST /api/lightning/refund-claim` also takes `offerProof`, a value only the buyer's own 402 carried: the MPP challenge id, the lnbtc accept's `extra.refundToken`, or the L402 macaroon (its expiry is not read for a claim). All three are made with `MPP_SECRET_KEY` (`offerProofMatches`, `src/lightning-refunds.js`) and nothing new is stored, so changing that secret ends the lnbtc and L402 values of earlier payments: repay what is owed first. Never put one in an invoice, its memo, a log or an answer (the failure answer says where the buyer finds it, never the value).
- **Lightning claim window:** an owed Lightning row waits `LIGHTNING_CLAIM_DAYS` (90) for its buyer's claim, then the hourly sweep moves it to `unclaimed` (held on our books, reported under the unclaimed-property rules, read by no alarm word). The window ends the wait, never the right: a valid claim on an `unclaimed` row is accepted and moves it back to owed (`reopenUnclaimedRefund`, before the invoice is kept) until the row is remitted; only a `remitted` row refuses a claim, with `claimFrom` naming the state program. The sweep closes the claim store's row (`refund_closed_at`) in one conditional update while the invoice on file is the one it judged, then moves the ledger row; a judged claim keeps its invoice and reopens the window in one update (`setRefundInvoice` `reopen`), and the claim and the sweep each move a row the other raced back to owed, so a kept invoice never sits on an `unclaimed` row (`scripts/test-refunds-overdue-lightning.js`, `-pg.js`).
- **Lightning debts and `refundsOwed=overdue`:** an owed Lightning row waits on its buyer's claim while the claim store holds its payment unheld with no refund invoice, or with one that has expired (`refundAwaitsBuyerClaim`, `src/lightning-refunds.js`). `/api/gateway-status` reads the overdue Lightning hashes from the ledger (`overdueLightningEvidence`), looks them up in one claim-store read (`getMany`) and passes those to `refundAlarmStatus` as `awaitingClaim`: they are left out of the overdue count (`awaitingClaimCount` on the operator view) and still count owed and aging. A held row, a live claimed invoice, a hash the store lacks, or a store that does not answer stays overdue (`scripts/test-refunds-overdue-lightning.js`, `-pg.js`).

## Lightning wallet service (`services/lightning-wallet`)
- The wallet's seed and SDK (`@buildonspark/spark-sdk`, pinned exactly in that package's own manifest and lockfile) live in a separate Railway service built from its own directory and Dockerfile; the main image never carries either (`.dockerignore`, `scripts/test-lightning-wallet-isolation.js`). The main server reaches it over private networking through `src/lightning-wallet-remote.js` with `LIGHTNING_WALLET_URL` and `LIGHTNING_WALLET_SECRET` (on both services); a real `LIGHTNING_WALLET_MNEMONIC` on the main server is never read (a boot line names it), only `test-fake:<seed>` for suites.
- Every `/v1` request is an HMAC over method, path, timestamp, nonce and body (30 s window, each nonce once); every answer is signed back over its status, the request's nonce and its body, so a changed or replayed answer is not read. No CORS, OPTIONS refused, bodies bounded (8 KB), JSON only; `/health` is the only unsigned route. Errors are fixed words, never the SDK's text.
- The rail gets a receive-only view (no send); `payInvoice` is reachable only through the operator's refund send (`lightningRefundWallet`). The service holds its own ceilings on sends: `LIGHTNING_WALLET_PAY_MAX_SATS` (5000, fee included) per send and `LIGHTNING_WALLET_PAY_DAY_MAX_SATS` (20000) per rolling 24 hours, in memory.
- Reachability: a transport failure, timeout, unsigned answer or 5xx marks the wallet down; a signed status read (every 30 s on the server's loop, or lazily at a 402 every 15 s) brings it back. While down the rail gets no wallet, so only the Lightning option leaves the 402 (no 402 waits on it) and the `lightning` word reads `unavailable` (heartbeat pages on it). Suites: `services/lightning-wallet/test.js`, `scripts/test-lightning-wallet-service-pg.js`; image check: `docker-build-check.yml` job `lightning-wallet-build-and-boot` (dispatch).
- Seed: `cd services/lightning-wallet && npm ci && node gen-seed.js <path> [network]` writes a new mnemonic (the SDK's `SparkWallet.initialize` with no seed) to a new 0600 file and prints only the path and word count.
- Rail settings (`src/lightning-config.js`; the rail is off unless every required one is set): `MPP_LIGHTNING=on`
  (the MPP `lightning` method; off by default), `X402_LNBTC=on` (x402 `exact` on `lnbtc`, mainnet only; off by
  default), `LIGHTNING_NETWORK` (`mainnet`, `signet` or `regtest`; no default, required here and on the wallet
  service). Clamped knobs: `LIGHTNING_MIN_PRICE_USD` (0.005, 0.001..1000: a route priced under it gets no
  Lightning offer), `LIGHTNING_INVOICE_EXPIRY_SECONDS` (600, 120..900), `LIGHTNING_MINT_MAX_PER_IP_MIN` (20) and
  `LIGHTNING_MINT_MAX_PER_MIN` (600) invoices minted, `LIGHTNING_SWEEP_HIGH_USD` (25: at or over it the
  `lightning` balance word reads `sweep_due`), `LIGHTNING_REFUND_MAX_FEE_SATS` (30, 0..1000: routing fees a
  refund send may pay, `src/lightning-refunds.js`). Suites only: `LIGHTNING_MEMORY_STORE=on` stands in for the
  state database with the test wallet outside production, and `LIGHTNING_TEST_RATE_USD` fixes the BTC rate
  (read only outside production with the test wallet or a regtest or signet wallet; unset by default).
