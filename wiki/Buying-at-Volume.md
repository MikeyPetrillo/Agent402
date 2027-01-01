# Buying at Volume

An agent that buys hundreds or thousands of calls in a burst, over x402 or MPP, needs four things: a price it can check before it pays, a retry that never pays twice, a ceiling on spend, and limits it can plan around. This page names each mechanism and the file that enforces it. The live figures, rendered from that code, are on the guide: [agent402.tools/guides/buying-at-volume](https://agent402.tools/guides/buying-at-volume).

## Prices

- [`/api/pricing`](https://agent402.tools/api/pricing) lists every route, its list price, the chains it takes (`networks`) and, on a route that runs as a job, its `async` block. Chains with a settlement premium or a price floor are listed under `payment.premiumUsdByNetwork` and `payment.minPriceUsdByNetwork`.
- The 402 is the quote for the request in hand. On the metered model routes it is computed from the body, and the paid retry is priced again from its own body (`acceptsForItem` in `src/payments.js`), so the paid retry carries the body that was quoted.
- Price changes are on the [changelog](https://agent402.tools/changelog). Read `/api/pricing` at the start of each burst.

## Throughput limits

There is no per-wallet rate limit on paid calls, and a paid call to an HTTP route meets no general request rate limit, nor does a paid tool call on the hosted connector. Every limit below answers before any payment is taken; the default column says how long to wait.

| What is counted | Default | Source |
|---|---|---|
| Unpaid price checks to priced catalog routes, per client address | 3,000 an hour; 30,000 an hour for the rest of the clock hour once that address settles a payment, and for 10 minutes after each paid call | `src/unpaid-quote-budget.js` (`PAID_CLIENT_QUOTE_MULTIPLIER`) |
| Unpaid quotes on `/v1/metered`, per client address | 60 a minute, 1,200 an hour (429, `Retry-After: 60`, with a `guide` link); past that, 2 more for each paid `/v1/metered` call from that address, used within 10 minutes, up to 600 a minute and 12,000 an hour. `Retry-After: 60` is the minute window; past the hourly figure the wait runs until the oldest quote in the last hour ages out | `src/unpaid-quote-budget.js` (`METERED_QUOTE_CREDITS_PER_CALL` and the `METERED_UNPAID_QUOTES_*` and `PAID_CLIENT_METERED_QUOTES_*` limits), enforced in `src/server.js` |
| Refused payment credentials on `/v1/metered` | the same figures, counted once a credential is refused | `src/server.js` |
| Refused payments on every priced route (an x402 exact payment on an EVM chain refused for a reason about the payment itself) | 60 a minute, 1,200 an hour per wallet, and the same per client address for payments the named wallet did not sign (429, `Retry-After: 60`). A payment that had expired, was already used or was refused here before counts against the address that sent it, not its wallet. Past the wallet's count, or twice the figure per client address, a signed payment that is live and unused goes on when its wallet's balance covers it. Payments sent at once wait their turn to be checked (503, `Retry-After: 5`, when none came in time). A payment that passes gives its place to the next one before its run starts, so a long paid run holds up no other check | `src/refused-credential-gate.js` |
| Payments that verified and then failed to settle for a reason about the payment itself, per wallet and per network | refused on that network at 3 in 15 minutes (9 for failures whose cause the settlement did not name, refused in words that blame no one) while failures are more than half of the wallet's outcomes there, or 40 whatever it settled | `src/gateway-settle-breaker.js` |
| Report and media runs that failed to settle or failed after the run, per buyer (signed payer, verified Tempo sender, credits key, else address) | blocked for 30 minutes (429, no `Retry-After`) at 3 in 15 minutes while failures are more than half of the buyer's outcomes, or at 10 whatever it settled | `COMPOSITE_GUARD_*` in `src/composite-spend-guard.js` |
| Unpaid requests with a body over 100 KB to a route that reads its price from the body, per client address | 60 a minute, 1,200 an hour (429, `Retry-After: 60`); no raise once the address has paid | `src/large-body-gate.js`, limiter in `src/server.js` |
| Paid calls in flight, per wallet, on every paid route that is not free through proof-of-work | the wallet's balance of the paying token on the paying chain must cover every call it has in flight plus the new one ([below](#paid-calls-in-flight)) | `src/inflight-cover.js` |
| Jobs per client address | 4 at once (429, `Retry-After: 30`) | `ASYNC_JOBS_PER_CLIENT` in `src/async-jobs.js` |
| Requests to the hosted connector (`/mcp`), per client address, or per account for an app signed in to pay from credits | 60 a minute and 600 an hour, for every request that is not a paid tool call. A tool call that is paid (from the signed-in account's credits, or by an x402 payment or an MPP credential in the call that is taken) is not counted. A call whose payment is refused is counted on its own, at 300 a minute and 3,000 an hour; past that, a call that carries a payment is refused until the count resets (429, `Retry-After` until the count resets). Calls that carry a payment not yet taken, in progress at once, are held to the room left in that count (503, `Retry-After: 5`, for a call past them, which is not counted) | `src/mcp-request-limits.js` (`AGENT402_MCP_REQ_PER_MIN`, `AGENT402_MCP_REQ_PER_HOUR`, `AGENT402_MCP_PAID_REQ_PER_MIN`, `AGENT402_MCP_PAID_REQ_PER_HOUR`) |

On the two failed-settlement rows a buyer's failures count against that buyer alone. On the first, a reason about the payment itself is its balance, its signature, or an authorization already used or expired; a signed EVM payer is counted on the network each payment named, and a Tempo sender, a credits key or an address is one key. Its 429 names the network and when it lifts (`refusedNetwork`, `retryAfterSeconds`, `retry: "other-network"`), and the same wallet can pay on another network the route offers at once. A settlement that could not complete on this server's side or the facilitator's (a timeout, a connection error, an HTTP error, a billing limit on this server's own account) is never counted against the wallet; a run of those is an operator alarm. A burst of them across many buyers is an operator alarm (`settleFailures` for `/v1`, `unsettledReports` for report and media runs, each `ok` or `burst` on `/api/gateway-status`) and is not a refusal.

An IPv6 /64 is one address. A stock x402 client sends one unpaid read and one paid retry per call, and only the unpaid read is counted. Once an address has paid, its unpaid price checks read against 10 times the figure for 10 minutes after each paid call (a final 200 that settled on any rail, or a credits debit; `PAID_QUOTE_TRUST_MINUTES` in `src/paid-quote-trust.js`, `PAID_CLIENT_QUOTE_MULTIPLIER` in `src/unpaid-quote-budget.js`). A `/v1/metered` quote past its plain figure needs a credit that a paid `/v1/metered` call earned, so a steady buyer is paced by its own paid calls and one cheap paid call raises the limit by only a few quotes. A payment credential that is refused still counts.

A tool can also answer a paid call 429 or 503 on its own account. A few tools set a cap of their own (runs at once, or uses in a day) and name it in the 429 they answer. A tool whose source is unavailable, or that paces its reads of a source and has no turn in time, answers 503 with `Retry-After`. Neither is charged on x402 or credits; a Tempo transfer sent before the call is recorded as owed and repaid after on-chain proof. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Paid calls in flight

A wallet's balance of the paying token on the paying chain must cover every call it has in flight plus the new one. On routes other than the report and media routes the balance is read inside about a second, and a wallet whose balance covers its calls can send as many at once as that balance covers: the coverage check sets no other limit on calls at once, and a route's own limit still applies. A call refused while another call from the wallet is settling answers within about a second (either takes up to about 3.5 seconds when a settlement lands during the read). A call the balance does not cover answers 429 with `Retry-After: 30`, or with the seconds left until the wallet's balance is read again (at most 10) when it was judged on an earlier call's read, or up to 60 once this server's daily budget of balance reads is spent; add funds, then retry after Retry-After; a call that arrives while another call from the wallet is still settling, and whose cover cannot be confirmed yet, answers 429 with `Retry-After: 5`.

When the balance cannot be read right now on those routes, the call is started if the last balance this server read for that wallet within the past 15 minutes, less what the wallet's payments have taken and its calls in progress hold since, covers it. Otherwise, and for a wallet this server has not read in the past 15 minutes, the wallet runs up to 4 calls at once (16 for a wallet with a payment on record) while its balance cannot be read, and a call past that answers 429 with `Retry-After: 5`. The report and media routes are the exception: the balance read is given up to five seconds, a call the balance does not cover answers 429 with `Retry-After: 30`, and while the balance cannot be read a wallet runs up to 4 calls at once there, whatever its record.

A Tempo pull credential in a multisig envelope is judged on its account's balance like any other, with no fixed number at once, once a payment from that account under the same multisig config has settled here. Until then, and under any other config, this server cannot confirm its account before the call runs: calls paid that way run up to 4 at once per client address, whichever account each names, and a call past that answers 429 with `Retry-After: 5` (`Retry-After: 30` on the report and media routes).

On Solana the balance is that of the token account the payment pays from, so a wallet paying from several token accounts at once is counted per account (a payment that names its accounts through an address lookup table is counted against the wallet's largest single account of the mint).

Each of these 429s carries `attribution: "ours"`, a `hint` and a `reason` naming the class (`cover-short` and `cover_short`, and so on) and a `fix`, and no input schema, since the input is fine. Each comes before anything runs; x402, the MPP evm method and a Tempo pull credential are not charged for it. Applies to x402 on EVM, Solana, Algorand and Stellar, the MPP evm method, a Tempo pull credential and a Circle Gateway batched payment. The two allowances are `INFLIGHT_COVER_UNREAD_MAX` and `INFLIGHT_COVER_UNREAD_PAID_MAX` (`src/inflight-cover.js`).

## Retries without paying twice

- **`Idempotency-Key`:** the same key, route, query and body, with the same credential or from the same wallet over x402 exact on an EVM chain under a new signature, returns the first 200 (`X-Idempotent-Replay: true`) with no second run and no second settlement; a copy that arrives while the first runs gets 409 `idempotent_request_in_flight` with `Retry-After: 2` (`src/idempotency.js`, store in `src/idempotency-store.js`).
- **Implicit replay on EVM payments:** the signed payment (network, payer, nonce) is the key, so a call first sent with no key returns its answer when the payment is re-sent, marked `X-Replayed-Answer: 1`; a call first sent with a key needs that same key, and a file is kept only for a call that carried one. Except on identity-bound routes, routes with a lasting effect and streamed calls.
- **Solana:** no implicit key; send `Idempotency-Key` with the exact payment header that went out the first time.
- On x402 a response of 400 or above is not settled, so a retry after one costs nothing extra. Read `PAYMENT-RESPONSE` on each answer to see whether it settled. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Slow calls

A route with an `async` block takes `Prefer: respond-async`: 202 and a `Location` job link at once, `GET /api/jobs/{id}` (free) until `status` is `completed` or `failed`, payment settled only on the delivered result, except a Tempo transfer sent before the call, which is repaid after on-chain proof if the run fails (`src/async-jobs.js`, `src/slow-routes.js`). agent402-client and agent402-mcp switch to jobs on their own.

## Spend caps in the packages

| Package | Per call | Across calls | Source |
|---|---|---|---|
| agent402-client | `maxPerCallUsd` ($5 default, 0 or off disables; `call(..., { maxUsd })` allows one call above it) | `dailyLimitUsd`, `maxPerHostUsd` (opt-in, rolling 24 hours, per instance); `maxTotalUsd` (opt-in, the whole life of one client, so one job) | `client/index.js` |
| agent402-mcp | `AGENT402_MAX_PER_CALL` ($5 default, 0 or off disables) | `AGENT402_BUDGET` (whole session, opt-in); `AGENT402_MAX_USD_PER_DAY`, `AGENT402_MAX_USD_PER_MONTH` (UTC day and month, opt-in, kept across restarts) | `mcp/index.js` |
| agent402-model-provider | `maxPerCallUsd` ($5 default, 0 or off disables) | none | `openclaw/index.js` |

Every cap is checked before a payment is signed. The $5 defaults protect your own wallet and cover every fixed price in the catalog; a value that is not a USD amount keeps the default. All three packages refuse an accept asking for a signing validity longer than a day (`MAX_VALIDITY_SECONDS` in each `known-assets.js`). `AGENT402_NETWORKS` (agent402-mcp) limits payments to the chains you list; the order decides between options of equal price.

## Rails

| Rail | Settles | When the call fails |
|---|---|---|
| x402 exact, EVM chain | after the tool answers, only under 400 | not charged |
| x402 exact, Solana | after the tool answers, only under 400 | not charged |
| x402 exact, Stellar | after the tool answers, only under 400 | not charged |
| x402 exact, Algorand | after the tool answers, only under 400 | not charged |
| x402 exact, Gateway batched (where offered; paid from a Circle Gateway deposit) | settled off chain by Circle Gateway after the tool answers, only under 400 | not charged |
| MPP `evm` charge | the same x402 settlement | not charged |
| MPP Tempo pull | broadcast after the tool answers, only under 400 | not charged |
| MPP Tempo push | final before the call runs | booked as a refund owed, repaid after on-chain proof |

Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

On the EVM chains and Tempo pull, a settlement whose outcome is not known when the call is answered is read on chain again; one that lands after a failed answer is booked as a refund owed and repaid after on-chain proof.

The long routes (report products, video, the slow media tiers) take x402 exact on EVM chains only, and Tempo is not offered on identity-bound or long-running routes. A Solana payment embeds a recent blockhash that lives 150 blocks, about 30 seconds at the current block time, so sign each one right before it is sent. A Solana payment refused for a missing or underfunded USDC account answers `retry: "fund-wallet"` with `Retry-After` (`src/svm-funding-refusal.js`).

## Metered chat

- Model ids: `GET /v1/models`. An unlisted id is refused before payment with `suggestions` and a `howToCall` retried with the first.
- Input size: each model's cap is `x402.meteredMaxInputChars` on `/v1/models` (`maxInputCharsFor` in `src/tools/llm-gateway-kit.js`); over it, `input_too_large` before payment, with `suggestions` of models whose window takes it.
- Every wire: both refusals are answered before payment on `/v1/metered/chat/completions`, `/v1/metered/messages`, `/v1/metered/responses` and `/v1/metered/gemini` alike (`src/gateway-prepayment.js`), each in the error object its SDK reads, with the same fields beside it.
- Per-call cap: a body quoting above `METERED_MAX_QUOTE_USD` is refused with a 400 before any upstream call.
- Set a client timeout of at least 120 s: the answer is generated and the payment settled before the response is sent, a few seconds on most calls, and a client that disconnects after the payment settles is charged without the answer (the charge is recorded as owed and reviewed for a refund).

## Errors

- 400, 422: input refused; the body carries `howToCall` (method, URL, ready body). Not charged on x402.
- 402: the first-contact body carries the offer, `howToCall` and, on a job route, `async`.
- 409: the same keyed call is still running; resend after `Retry-After`.
- 429, 503: a limit or a busy route; wait `Retry-After`. image-ocr answers 503 `large-image-busy` while it reads another large image.
- 422 with `attribution: "caller"` or `"upstream-access"`: a URL you supplied answered with a 4xx, or refused this server's access.
- 502, 503 with `attribution: "upstream"`: a source the tool reads answered with a failure (its own status rides in `upstreamStatus`), not the input; retry later or pick another source.
- 502, 503, 504 with `attribution: "ours"`: our side: our time limit passed (`hint: "our-deadline"` or `"budget-spent"`), our DNS lookup failed (`"our-egress"`), the source refused our own key (`"our-key"`), our own allowance or pacing (`"our-allowance"`, `"our-pacing"`), or a defect in our own code (`"internal"`); `hint: "smaller-input"` means an input this long outlasts the limit. Retry the same call, or send a shorter input when the hint says so.
- 502, 503 with `attribution: "unknown"` and `hint: "connect-failed"`: the connection to a source failed before any answer (refused, reset or unreachable), and nothing shows which side failed; retry the same call later.
- 504 with `hint: "source-timeout"` or `"source-unreachable"` (`attribution: "unknown"`): a URL you supplied did not answer within our limit, or could not be connected to; check the URL, or retry.
- A 502 or 504 arrives as a 503 with `originalStatus` (502 or 504) in the body and the `X-Agent402-Original-Status` header; read the lines above by `originalStatus`.

See also: [[Paying with x402]], [[Paying with MPP]], [[LLM Gateway (OpenAI /v1)|LLM-Gateway]], [[Agentic Finance]].
