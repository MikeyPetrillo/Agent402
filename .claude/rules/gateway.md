---
paths:
  - "src/tools/llm-*.js"
  - "src/gateway-*.js"
  - "src/model-catalog.js"
  - "src/upstream-costs.js"
  - "src/speech-additions.js"
  - "src/judge-timing.js"
  - "src/tools/judge-kit.js"
  - "src/handler-input.js"
  - "src/tools/*-report-kit.js"
  - "src/report-*.js"
  - "src/house-style.js"
  - "src/sample-reports.js"
---

# LLM gateway and report products

Loaded when a gateway, metering, model-catalog or report file is read.

- **LLM gateway:** `src/tools/llm-gateway-kit.js` (OpenAI chat wire), `llm-messages-kit.js`
  (Anthropic Messages), `llm-responses-kit.js` (OpenAI Responses); flat tiers plus a metered
  tier whose 402 is a per-request quote. `handlerInputOf(req)` (`src/handler-input.js`) is the
  one input object for pricing and serving; a body nested past `MAX_INPUT_DEPTH` (64) is refused
  there with a 400 before any handler walks it. Streams commit 200 only on the first `data:` frame.
  Every paid upstream call of a gateway route is made behind a settle point
  (`settleBeforeUpstream`, `src/settle-first.js`; `.claude/rules/payments.md`, Settle first):
  `fetchOpenRouter` and `fetchDirectUpstream` await it, each attempt loop awaits it after the
  link's own checks and the key check (`assertOpenRouterConfigured`), and the embeddings, rerank
  and speech handlers await it before their own fetch. A new upstream call goes behind one, after
  every check that can refuse the buyer's input. Each paid answer notes its upstream cost on the
  run's scope (`noteRunUpstreamUsd`, from `stripBilling` and a discarded answer), which the
  settle-first budget meter reads only if the run ends unsettled.
  Every metered route (chat, Messages, Responses, generateContent) refuses a model id missing from the upstream's live model list with a 400
  before any payment gate (`meteredPrePaymentRefusal` in `src/gateway-prepayment.js`, one check over a
  row per wire: where the model id is, how the input is counted, the wire's own error object;
  each wire's validation throws the same verdict through `refuseUnlistedMeteredModel`; `src/model-catalog.js`, read every 10 minutes and on a miss at most once a
  minute; fails open with no read under 30 minutes old; retiring ids and ids with successors are left to their fallback;
  `MODEL_CATALOG_URL` points the read at a stub). A hyphenated version in an id (`v4-1`) is read
  as its dotted form only when that exact dotted id is on the fresh live list.
  **Per-model input cap:** `maxInputCharsFor(tier, model)`: the metered tier's floor (200,000
  chars) on every model, raised to `METERED_CHARS_PER_CONTEXT_TOKEN` (3) chars per token of a
  larger live context window, up to `METERED_MAX_INPUT_CHARS_CEILING` (1,000,000, the
  /v1/metered body bound); `/v1/models` publishes each model's own value as
  `meteredMaxInputChars` (a vendor wildcard reads the floor). **Pre-payment size refusal:** a
  metered body over its model's cap is refused with a 400 (`input_too_large`,
  `maxInputChars`, `inputChars`, `hint: trim-input`, larger-window `suggestions`) before any
  payment gate on every wire, as the unknown-model refusal is; each wire's own validation is the
  counter, and the message names that wire's route (`inputTooLargeError`'s `pathByTier`).
  **Upstream HTTP errors:** every wire reads one through `upstreamHttpError` (buffered and
  streamed): a provider 4xx about the request is `upstreamRejected` and the route binder answers
  400; `scripts/test-llm-wire-parity.js` sends each caller mistake and upstream condition to every wire. A Tempo push credential skips the pre-payment check and is answered by its
  gate, which books the transfer as owed; a refusal to one names that exception in its charge
  sentence (`PUSH_EXCEPTION`, `withPushException` in server.js).
  **Large quotes:** a /v1/metered body of 16k chars or more is counted before the gates by
  `warmQuoteTokenCounts`, which yields the loop every 64 KB or 8 ms of BPE and keeps each count
  for 60 s (8M chars at most); the synchronous quote reads the kept count. An unpaid quote is
  limited per address (60/min); a request carrying a payment-shaped header is counted against a
  separate budget of the same size once its credential is refused (a final 401 or 402), so a
  verified payment never spends it. A pre-payment refusal (unknown model, input too large)
  writes its tool_calls row and PostHog events inside a per-address budget at the same figures
  (`prePaymentWriteLimiter`, `allowWrites` in `src/prepayment-refusal.js`); past it the 400 is
  answered unchanged and only those writes are left out, so the budget never refuses a request.
  `GATEWAY_METERED_BILLING=on` gates metered settlement, the buffered override and a credits
  stream's debit on finish alike (`recordStreamedUsage`, `meteredUsdOf` in `src/gateway-meter.js`).
  `METERED_MEDIA=on` (default off; needs `GATEWAY_METERED_BILLING=on` too) adds speech (`tts-kit.js`),
  transcription (`stt-kit.js`, never a transcript served on a second billed attempt) and embeddings
  (`embed-kit.js`): each reports its served usage through `setMeterSentinel`, so an upto, channel
  (`batch-settlement`) or credits buyer settles that under the price. `isMeterable` reads `upto`,
  `batch-settlement` and credits; an exact payment is never metered (`scripts/test-batch-settlement.js`).
- **Model retirements** (`RETIRING_MODELS` in `llm-gateway-kit.js`): each id maps to the successor
  `canonicalModel` serves from `until` (`asItselfUntil` serves the id as itself before that day).
  `keepOn: [tierSlug]` keeps the id admitted by its exact name (or a dated snapshot, or a routing
  variant) on a tier whose list no longer names it, never as a family prefix (`retiredKeepAdmits`,
  llm-kit's `tierAdmits`); a family member a tier keeps carries its own `keepOn`; `asItself: { flex, efforts }` holds the flex attempt and
  reasoning-effort row that apply only while the id is still served as itself (`pendingAsItself`).
  Tests move the clock with `setRetiringClockForTest`; `MODEL_RETIREMENTS_NOW=<ISO date>` runs
  `scripts/test-model-retirements.js` as of that day, to prove a change passes after a date.
  A tier's list is advertised through `advertisedPrefixes` (`/v1/models`, the live guard's rules 1
  and 1b): an exact id past its `RETIRING_MODELS` date shows as its successor where the tier admits
  it, once, else is left out. `scripts/test-model-retirements.js` fails a tier list that still names
  an id past its date and checks `/v1/models` and every tier's advertised list on each retirement
  date. Live guard rule 4 on the metered tier (`meteredRowFit`, `METERED_MIN_FIT_SHARE` 0.5): that
  tier sends the row as `provider.max_price` (`meteredBoundFor`), so a row fails only when no
  endpoint, under half, or no tool-capable endpoint (where any takes tools) fits under it. Flat
  tiers keep the dearest-routable-endpoint rule. A row is not raised to admit one dear endpoint.
- **Cache-write factor** (`cacheWriteFactor`, read by `worstCaseUpstreamCost`, so by every flat
  clamp and metered quote): Anthropic's write premium, and from `GEMINI4_CACHE_WRITE_FROM`
  (2027-01-12 UTC) every Gemini 4 id at the table's `vendor.google.gemini4CacheWriteFactor`
  (REQUIRED; a loaded table without it refuses a Gemini 4 call from that day, 503). The answer's
  `usage.cost` is the upstream's own bill either way; tests move the date with
  `setCacheWriteClockForTest` (`scripts/test-upstream-costs.js`).
- **Reasoning fitted to the output cap** (chat, Messages, Responses; `reasoningForLink`,
  `fitEffortToBudget`, `fitBudgetForAnswer` in `llm-gateway-kit.js`): on each outbound link a
  buyer effort above "low" is sent as "low" when the link's cap is under `smallBudgetThreshold`
  (the tier's default output budget, the threshold `smallBudgetEffort` reads), and a reasoning or
  thinking budget is lowered to leave a quarter of the cap (never under the provider floor). A model
  flagged `reasoningOutsideMaxTokens` is left as sent. The normalized body, the cache key, the
  clamp and the metered quote read the buyer's own values; only the outbound link changes, and it
  only gets cheaper. An empty-for-length answer from OpenRouter gets one same-model run at the
  model's lowest effort (`retryEmptyAtLowestEffort`: once per call, only when
  `recoveryRunAffordable` holds, the payment window leaves time and the timed-out budget is not
  spent), metered at the served run alone; then the walk is as before. Disclosure:
  `agent402_reasoning_adjusted {field, requested, used, reason}` on the answer, the same JSON in
  `X-Agent402-Reasoning-Adjusted` on a stream. It adds no refusal. Suite:
  `scripts/test-llm-answer-fit.js`.
- **Judge timing** (`src/judge-timing.js`): every backend read of a judgment (`noteJudgeBackend`,
  with how it ended: ok, failed or unconfirmed) and every walk (`noteJudgeWalk`: its whole time, the
  backends it tried, whether the first one answered) is timed in this process: the newest
  `JUDGE_TIMING_SAMPLES` (500) durations per backend and per walk, and counters; no payer, input
  or answer. `/__operator/judge-timing.json` reads p50 and p95; once an hour, while calls arrive,
  the same figures go to the log. Suite: `scripts/test-judge-timing.js`.
- **Long-context judgment bounds** (`LONG_LIMITS`, `src/tools/judge-kit.js`): `POST /v1/judge/long-context`
  takes a state of at most `JUDGE_LONG_MAX_STATE_CHARS` (default 1000000) characters and sends upstream a
  body of at most `JUDGE_LONG_MAX_BODY_BYTES` (default 1048576) bytes, read after the parse; past either
  it is a 400. Its upto ceiling is one token per byte of that body, at most
  `LONG_CONTEXT_TOKENS`, and its JSON parser takes `LONG_CONTEXT_PARSER_BYTES` (2 MiB) for the escaping.
  The published route description and schema read `LONG_LIMITS`, so they follow a changed bound
  (`scripts/test-judge-long-context.js`).
- **The Jev version** is set in `src/jev-model.js` alone (`JEV_PINNED`; `JEV_NAMED` is what a buyer may
  name). Compare the new version on the labeled sets and re-measure the three judge thresholds named
  there before moving it.
- **Judgment over OpenRouter** (`src/decision-one.js`): Decision-1, Gemini Decision-1 and the
  pinned Jev version (`jevOpenRouterModel`) on OpenRouter's Decisions endpoint, each on while
  `OPENROUTER_API_KEY` is set and its own switch is not `off`: `DECISION_ONE`, `GEMINI_DECISION`,
  `JEV_OPENROUTER` (`openRouterDecisionsEnabled`). The Decision-1 leg goes to its successor model
  (`decisionOneModel()`) only while `DECISION_ONE_SUCCESSOR=on` and the table has
  `vendor.decisions.decisionOneSuccessor`, the rate that then prices the leg; otherwise the current model. Every body carries `data_collection: "deny"`, and
  `zdr: true` for a model whose every endpoint is ZDR (`DECISIONS_ZDR_MODELS`). /v1/judge walks its
  backends in `firstAnswer` (judge-kit); the internal judges (discovery rerank, wish classification,
  tool-judge, the decide planner) walk the OpenRouter legs in turn. /v1/judge stops at any leg that
  may have billed us (`mayBeBilled`: a timeout, or a 200 the caller cannot use); only a certain
  non-charge (refused, 5xx, 429, credentials) passes to the next leg. The internal judges stop after
  an OpenRouter leg that may have billed, but a TypeSafe-leg timeout or unusable 200 still goes on to
  OpenRouter: that spend is ours, bounded by the daily ceilings. Suite: `scripts/test-decision-one.js`.
- **OpenAI's models by name** (`src/tools/openai-upstream.js`: `llm*`, `embed*`, `/v1/embeddings`,
  `transcribe*`, `image-gen*`): `postOpenAi` sends an id in `OVER_OPENROUTER` over OpenRouter pinned to OpenAI's
  endpoint, then to api.openai.com while `OPENAI_API_KEY` is set, and answers OpenAI's wire either way. Only a
  failure that billed nothing is tried again; OpenAI's refusal, a content check, a timeout and a lost connection are
  final. Both routes count in the `openai` daily ceiling. An id joins the list only once read there with the same
  model, inputs and rate. `moderate` and ada-002 are direct only; so is a field OpenRouter would drop
  (`refusedFieldOf`). gpt-6-luna decisions are judge-kit's `luna-openrouter` leg; a JSON part or a score question on
  `/v1/decisions` asks OpenAI's API first. `OPENAI_OVER_OPENROUTER=off` sends everything direct.
  Suite: `scripts/test-openai-upstream.js`.
- **Places a model's company does not serve** (`src/provider-regions.js`): the buyer's country is the CDN's proven one
  (`saleLocationOf`; unproven: every model is served), and a loopback replay carries it in `X-Agent402-Via-Place`, read
  only beside this process's own secret. From such a place the request runs in a scope that `allowedModels` (a chain),
  `modelHere` (a kit's own pick) and `defaultModelFor` (a tier's `defaultsElsewhere`) read; a call only OpenAI or
  Anthropic can answer is a 403 before any job, quote or payment (`modelsFor` on the definition,
  `src/provider-region-tools.js`), and `preValidateInput` gives the same refusal on every other gate. `assertModelHere`
  stands ahead of the settle point of each upstream call. A new call to either company's model goes behind it, and a
  new model-backed tool is wired there or listed in the suite. Card reports and monitors are refused at the sale (`assertReportSoldHere`, `src/report-sale-region.js`, on the product the door resolved), and a
  sold one is always written (`outsideProviderRegions`). `PROVIDER_REGIONS=off` turns it off; counts by country on
  `/__operator/provider-regions.json`. Suite: `scripts/test-provider-regions.js`.
- **Second opinion** (`src/tools/second-opinion-kit.js`): one question to the models in `PANEL`, one combined answer.
  Each model is an exact id with no fallback (its name is in the answer), and no call starts unless the run's spend plus
  that call's worst case is inside the margin share of the price. It may settle first. What a 5xx run
  was billed feeds the settle-first budget meter and the `failed-runs` row of `upstreamBudgets`
  (`BUDGET_FAILED_RUN_CENTS`), an alarm; it is never counted against the buyer. Suites: `scripts/test-second-opinion.js`, `scripts/test-pricing-margin.js`, `scripts/test-provider-regions.js`.
- **Report products:** kits under `src/tools/*-report-kit.js`, `src/report-tiers.js`,
  house style in `src/house-style.js`, samples in `src/sample-reports.js`. The synthesis model is one
  decision for every kit (`reportSynthModel()`, `src/report-synth-model.js`): the newer model while the
  private table has a row of that exact id (in `REQUIRED_MODEL_ROWS`), the prior model otherwise
  (`scripts/test-report-synth-model.js`). Every kit that serves
  model prose passes it through `sanitizeReportProse` (`src/report-grounding.js`: a link stays a
  link only to a listed source's host; images and raw HTML are removed) and wraps fetched text in
  `quotedMaterial`; `scripts/test-report-prose-filter.js` runs each kit.
- **Card report refunds owed:** a buyer's poll of an owed refund (`retryOwedRefund` in
  `src/human-checkout.js`) waits `OWED_RETRY_WAIT_MS` (8 s) for Stripe, then answers with the
  stored owed record while the retry runs on and records its own outcome. One retry per record is
  open at a time; one still open after `OWED_RETRY_ABANDON_MS` (5 minutes, past the Stripe
  client's own waits) is given up so a later poll starts another. Every refund create carries the
  payment's idempotency key, so two calls are one refund, and a late failure never writes over a
  recorded refund (`scripts/test-human-checkout.js`, `scripts/test-refund-owed-card.js`).
- **Buffered attempt deadline** (chat, Messages, Responses; `bufferedAttemptMs` in
  `llm-gateway-kit.js`): under an x402 EVM authorization (`evmWindowBounds`: an EIP-3009
  validBefore or a Permit2 deadline in the request's own payment header), each non-stream
  attempt's timeout is 10 s plus the output cap it is sent with (the tier's default cap when the
  buyer sent none) at 30 tokens a second, never under `UPSTREAM_TIMEOUT_MS` (90 s) and never over
  `clientSafeAttemptMs()` (the published client timeout, `meteredClientTimeoutMs()`, less 10 s:
  110 s). Credits, Tempo, Stripe, Solana, Stellar and Algorand keep 90 s. `LLM_ATTEMPT_MAX_MS`
  only lowers it. `paymentWindowTimeoutMs` then shortens it to the EVM authorization's settleable
  life and the CDN sync window as before. The call's deadline is recorded for the slow-paid alarm
  (`noteChatAttemptBound`, `src/slow-paid-calls.js`), so a chat call reads as slow only past it.
  The body read is under the same signal (`readUpstreamBody`, `src/upstream-deadline.js`: every
  gateway wire, embeddings, rerank, speech, images, and the direct OpenAI text and image kits): a
  timeout while reading is a 504 marked `upstreamTimeout` and counts in
  `LLM_MAX_TIMED_OUT_ATTEMPTS`; a connection the upstream closes mid-body is a 504 that walks to the
  next model; both carry `notChargedOn(req)` on a route call; an abort reason we raised (client
  gone, drain) is rethrown as it is. Suites: `scripts/test-gateway-resilience.js`,
  `scripts/test-llm-timed-out-budget.js`, `scripts/test-slow-paid-alarm.js`.
- **Metered client timeout:** `meteredTimeoutSentence()` (`src/metered-lead.js`, from
  `UPSTREAM_TIMEOUT_MS`) is the one wording on every surface that describes a metered call: the
  metered tool pages, `/pricing`, `/docs`, the guides, and a metered route's first-contact 402
  body as `clientTimeout` (`{ seconds, note }`, body only). `wiki/Buying-at-Volume.md` and the
  README type it; `scripts/test-wiki-facts.js` pins each to the derived text.
- **Card report first poll:** a session with no record yet is read from Stripe before anything is
  decided (`fulfill`); the poll waits `SESSION_READ_WAIT_MS` (8 s) and is then answered
  `generating`, with nothing recorded (never `unpaid` or `not_found` on an unanswered read). One
  read per session is open at a time; when it answers late, `fulfill` runs once more from that
  session, so a paid session starts its report without another poll. A read open past
  `SESSION_READ_ABANDON_MS` (5 minutes) is given up and its answer unused.
- **Direct upstream (off by default):** `src/gateway-direct-upstream.js`. With `DIRECT_UPSTREAM_URL`
  (https; plain http only to loopback), `DIRECT_UPSTREAM_KEY` and `DIRECT_UPSTREAM_MODELS`
  (`<openrouter id>=<upstream id>,...`) all set, the chat wire (`llm-gateway-kit.js` makeHandler,
  plain and streamed; Messages and Responses stay on OpenRouter) adds one attempt before the first
  OpenRouter attempt of each listed model. `DIRECT_UPSTREAM_SHARE` (0-100, default 100; invalid
  reads 0) is the A/B draw per attempt; `DIRECT_UPSTREAM_TIMEOUT_MS` (default 45000, capped by the
  payment window) bounds it, and a direct timeout does NOT count in `LLM_MAX_TIMED_OUT_ATTEMPTS`
  (OpenRouter keeps its whole budget). A non-stream direct body is read under
  `DIRECT_UPSTREAM_MAX_BYTES` (default 4 MB; over it is a `malformed` failure). A per-process
  breaker opens after `DIRECT_UPSTREAM_BREAKER_FAILS` (default 3) consecutive counted direct
  failures, the upstream's own answers only (`DIRECT_BREAKER_COUNTED`): auth (401/403), quota
  (402), 429, 404/405, 5xx, a refused or reset connection (`connect`), malformed or oversized
  body, late error, missing cost. Our own timeout (`timeout`) on a prompt at or past `HEAVY_INPUT_SHARE` of the tier's input cap, a
  lookup our resolver could not finish or a route our side lacks (`egress`; a host name that does not resolve is `connect` and counts), a stream cut with no status (`stream`), a refusal of the request itself (any other
  4xx, bucket `refused`), a client gone and an empty answer do not count; an answer resets it. Our own `timeout` on a shorter prompt counts like the upstream's own failure. One exception: our own `timeout` on a long prompt on the direct link on `UPSTREAM_UNANSWERED_MIN` calls from `UPSTREAM_UNANSWERED_MIN_CALLERS` callers inside `UPSTREAM_UNANSWERED_WINDOW_MS`, with no answer between, opens it at once (`src/unanswered-rule.js`; the log says "did not answer within our limit"). An attempt deadline the caller's own payment window shortened (`clamped`) feeds neither count. No call
  goes direct while open (`DIRECT_UPSTREAM_BREAKER_OPEN_MS`, default 5 minutes, skip bucket
  `breaker_open`); after that it is half-open (reads ok publicly) and the next call that passes the
  price check and the share draw takes the one trial: a success closes it, a counted failure
  reopens it, an uncounted outcome passes the trial on. Only text
  messages (system/user/assistant) and `DIRECT_ALLOWED_PARAMS` go there, plus `reasoning` in the
  one shape the upstream takes (`DIRECT_REASONING`: `{ effort }` alone, so the tiers' effort default
  from `REASONING_MODELS` rides along); tools, images, response_format, logprobs, any other
  reasoning shape (a budget, `exclude`, `enabled`), service_tier, plugins or any other field keep the
  call on OpenRouter (skip bucket `param:<field>`). Every body carries `provider: { zdr: true }`
  (set last, over anything the attempt carried) and the clamped `max_tokens`. Any failure
  (connect, timeout, 402, 429 without retry, 503, 5xx, other 4xx, an error object in a 200 body
  after leading whitespace, a non-JSON or messageless body, a missing cost) is a walkable 502/503/504
  and the same model goes to OpenRouter; so is an empty refusal or an empty `length` answer from
  the direct attempt (only an OpenRouter empty answer skips the model's remaining attempts). A
  stream's charge sent in a frame of its own, before or after a cost-less usage frame, is carried
  to that frame and metered once. The answer's cost (an `x_*` object's integer
  `charged_micro`, else an `x-*-charged-micro` header, else `usage.cost`) becomes `usage.cost`, so the
  shared path strips and meters it once; `x_*` fields are removed from bodies and stream frames, and
  the upstream's model id is relabeled to the buyer's. A/B counts and p50/p90 latency per upstream:
  `/__operator/direct-upstream.json`; PostHog `gateway_usage.upstream`. While configured, /privacy
  adds a sentence and a Third parties item (`DIRECT_UPSTREAM_NAME`, printed escaped, and
  `DIRECT_UPSTREAM_POLICY_URL`, linked only as a parsed https URL; unset: "a direct inference
  provider"), the location sentence gains its exception, and the page prints the later of its date
  and `DIRECT_UPSTREAM_SINCE` (once reached; a boot warning while configured without a valid one).
  Suite: `scripts/test-direct-upstream.js`.
- **Switching the direct upstream on (Railway; names only, values never in the repo):**
  required: `DIRECT_UPSTREAM_URL` (the base ending in `/v1`; unset = off), `DIRECT_UPSTREAM_KEY`
  (bearer; unset = off), `DIRECT_UPSTREAM_MODELS` (`<openrouter id>=<upstream id>,...`, the only ids
  ever sent; unset or unparsable = off) and `DIRECT_UPSTREAM_SHARE` (`50` for a split; unset reads
  100, so set it explicitly). The price guard needs a threshold: `DIRECT_UPSTREAM_MIN_SAVING_PCT`
  or, unset, the private table's `vendor.direct.minSaving` (neither: 0). The direct listing at
  `<URL>/models` must price each mapped id, or the guard keeps it on OpenRouter (`price_unlisted`).
  /privacy reads `DIRECT_UPSTREAM_SINCE` (the date the disclosure took effect; unset: the page
  keeps its date, with a boot warning), `DIRECT_UPSTREAM_NAME` (unset: "a direct inference
  provider", with a boot warning) and `DIRECT_UPSTREAM_POLICY_URL` (unset: no link); the sentence,
  the Third parties item and the location exception print whenever the first three switches parse.
  Optional, with their defaults: `DIRECT_UPSTREAM_TIMEOUT_MS` 45000, `_MAX_BYTES` 4 MB,
  `_BREAKER_FAILS` 3, `_BREAKER_OPEN_MS` 5 minutes, `_PRICE_REFRESH_MS` one hour,
  `_PRICE_TIMEOUT_MS` 15 s, `_PRICE_MAX_BYTES` 4 MB, `_MEASURE_WINDOW` 200, `_MEASURE_MIN` 30,
  `_MEASURE_PROBE_PCT` 2. At any share only attempts whose model id is a key of the map (exact,
  case-insensitive; a `:variant` suffix does not match) get a direct attempt
  (`withDirectAttempts`); every other model's chain is unchanged. A direct failure, an empty
  direct answer included, walks to the same model on OpenRouter, and the buyer is settled once,
  from the answer that served. The Actions secrets `DIRECT_UPSTREAM_URL` and
  `DIRECT_UPSTREAM_MODELS` turn on the listing check in `model-drift.yml` (optional).
- **Direct upstream spend and balance words (alarms only):** `src/direct-upstream-spend.js`. Every
  answer the direct upstream billed (served, or discarded as empty; `callDirectUpstream` and the
  stream's `onUsage` in `streamDirectUpstreamTo`) books its cost to the UTC day: the upstream's own
  reported charge, else its usage tokens at the private table's model row (longest prefix), else it
  counts as unpriced. The day is this process's and a shared day counter's
  (`createSharedDailySpend("direct-upstream-day")`), the word reads the larger; one shared write
  is in flight at a time, later bookings are carried behind it (a hung store holds one command).
  `directUpstreamSpend`: off (unconfigured, or `DIRECT_UPSTREAM_DAILY_ALERT_USD` 0/off), unknown
  (a shared store whose day this process has not read yet), ok, high (at or past the threshold,
  default 5; malformed reads the default). `directUpstreamBalance`: off (unconfigured or share 0),
  starting (no served direct answer and no 402 in this process yet), ok, exhausted (the latest of a
  402 balance refusal and a served direct answer is the refusal; per process,
  `directBalanceState`). The pagers page on high and exhausted, close on ok and off, and do neither
  on unknown or starting, so a deploy never closes a balance issue the new process cannot judge.
  Rollback: a build before these words publishes neither field, so the pagers do nothing for them
  and an open spend or balance issue stays open until closed by hand. A 402 is a counted breaker failure:
  the call walks to OpenRouter and is served, and three in a row open the breaker
  (`directUpstream` degraded). Neither word refuses, caps or reroutes anything. Words publicly;
  figures on the operator view and `/__operator/direct-upstream.json`. Suite:
  `scripts/test-direct-upstream-spend.js`.
- **Direct upstream price guard:** `src/gateway-direct-pricebook.js`. A direct attempt is taken only
  when a per-call eligibility check passes: the kit's input estimate (the clamp's own estimate for
  the link; `estimateInputTokens` of the direct body on the metered tier) times prompt price plus
  the clamped `max_tokens` times completion price, on the listed prices of both routes, direct
  against the lowest routable OpenRouter endpoint for the model (priority-tier
  `*/fast|ultrafast|priority` endpoints and any endpoint above the call's `provider.max_price`
  excluded; `PRIORITY_ENDPOINT_TAG`, shared with `scripts/test-gateway-model-ids.js`), with a
  private threshold applied. A price book refreshed in the
  background (`startDirectPriceBook` at boot; never on a request) reads `<DIRECT_UPSTREAM_URL>/models`
  (public, no key) and each mapped model's OpenRouter `/endpoints`, each body under
  `DIRECT_UPSTREAM_PRICE_MAX_BYTES` (default 4 MB); a failed read keeps the last good one, and a
  refresh with a failed read is retried after 1, 2 and 5 minutes (`PRICE_RETRY_BACKOFF_MS`). Fails closed to OpenRouter: no read yet, older than three intervals, a model missing
  from the listing, an unparsable, zero or negative prompt or completion price, a non-zero
  `request` fee, no routable endpoint, a non-positive estimate. Measured backstop: each answer's reported
  cost (direct: its own charge; OpenRouter: `usage.cost`, priority answers left out) over what that
  upstream's listed prices charge for the same prompt and completion tokens, a ratio per model per
  upstream; a side with the minimum sample scales its listed per-call figure by its ratio before the
  comparison (unlike traffic on the two sides is never compared as is). Once a side holds its sample
  the scaled comparison decides both ways: a call the listing alone would keep on OpenRouter goes
  direct when the scaled figures pass the threshold (bucket `measure_admit_sent`), and a call the
  listing passes and the scaled comparison keeps on OpenRouter still goes direct on
  `DIRECT_UPSTREAM_MEASURE_PROBE_PCT` (default 2) so the direct ratio keeps its samples (bucket
  `measure_probe_sent`); a call neither passes is a `price_guard` skip and is never probed. Skips are bucketed on the A/B stats (`price_unreadable`, `price_unlisted`,
  `price_bad_price`, `price_request_fee`, `price_no_endpoint`, `price_estimate`, `price_guard`,
  `measured_guard`, `breaker_open`). Env: `DIRECT_UPSTREAM_PRICE_REFRESH_MS` (default one hour),
  `DIRECT_UPSTREAM_PRICE_TIMEOUT_MS` (default 15 s), `DIRECT_UPSTREAM_MIN_SAVING_PCT` (0 to below
  100; unset reads the private table's `vendor.direct.minSaving` fraction (a required key: a table
  without it reads `partial`); neither means 0; the value is policy and is never written in the repo), `DIRECT_UPSTREAM_MEASURE_WINDOW`
  (default 200), `DIRECT_UPSTREAM_MEASURE_MIN` (default 30), `DIRECT_UPSTREAM_OR_MODELS_URL` (test
  stubs). `/api/gateway-status` `directUpstream.status` is a neutral word: `off`, `starting` (no
  refresh has read everything yet and retries are left), `ok` or `degraded`. Only `breaker_open` and
  `book_unreadable` read `degraded`; a model the check keeps on OpenRouter (`listed_prices`,
  `measured_cost`) is correct routing and reads `ok`. The operator read adds `reason` whenever there
  is one.
  Heartbeat and the status Worker page on `degraded` under one neutral title, with a body naming the
  word and the operator path only, and close on `ok`/`off`. Figures (listed prices, lowest
  endpoint per unit, ages, measured ratios, threshold, breaker counts) are on
  `/__operator/direct-upstream.json` only; logs print the word and the reason code.
  `model-drift.yml` grades the listings every 6 hours when the `DIRECT_UPSTREAM_URL` and
  `DIRECT_UPSTREAM_MODELS` Actions secrets are set (unset: skipped with a note); since the ids are a
  secret its lines carry counts and reason codes only, never an id or a price
  (`scripts/test-model-drift-redaction.js`). Suite: `scripts/test-direct-upstream-cost-guard.js`.
- **Hard daily ceilings** (`src/upstream-hard-caps.js`, `HARDCAP_*`): a unit is a call the upstream may have
  served. It is taken before the call and given back when the call provably never left this process
  (`neverReachedUpstream`: the name did not resolve, the connection was refused or never opened, or the signal was
  already aborted at the call) or the upstream refused it before any work (`upstreamRefusedBeforeWork`: a 4xx answer;
  also an SDK's named AuthenticationError, RateLimitError or ServiceBusyError). A 2xx, 3xx or 5xx
  answer, a timeout and a reset keep their unit. The operator view counts the units given back as `releasedToday`.
  Suite: `scripts/test-upstream-hard-caps.js`.
- **CoinGecko unpaid reads per caller:** `COINGECKO_UNSETTLED_PER_CALLER_HOUR` (default 8) is the most places one caller holds an hour in the share of CoinGecko reads for unconfirmed coin ids; past it that caller's ids are checked against the coin lists first, and no call is refused for it (`src/tools/coingecko-rate.js`).
- **Crypto price second source:** crypto-price reads Hyperliquid `metaAndAssetCtxs` only through
  `src/tools/hyperliquid-shared.js` (shared 5 s TTL; its transport validates shape before the cache stores it).
  A suite that counts every fetch must answer `api.hyperliquid.xyz` itself
  (`scripts/test-coingecko-rate.js`).
- **Quoted material:** every report kit hands the model third-party text inside `quotedMaterial` blocks
  (`src/report-grounding.js`) and carries `QUOTED_MATERIAL_RULE`, or `QUOTED_DATA_RULE` (the same rule without its
  citation sentence) where the report lists no numbered sources: the domain audit's probe blocks and the token risk
  report's token, holder, liquidity and web blocks. The insider report quotes its issuer line and every table (filer-written
  names, roles, security titles); the LinkedIn article quotes the research report and its source list. The IPO digest
  calls no model: each filer-written field reaches its markdown through `filerText` (one line, no link, tag or quote
  marker). `scripts/test-report-grounding.js` runs each with a planted directive.
- **Image links** (`src/tools/llm-images-fast-kit.js`): a tier walks `tierLinks(tier)`: its `chain`, then each
  `rowGated` link whose bounds are in the private table (`media.<id>`; the row is the switch, added after a
  supervised call, and is not a required key); public copy and the wiki name the chain only. Every image call sends `response_format: "b64_json"`. Suite:
  `scripts/test-images-row-gated-link.js`. Three optional inputs on every image tier (`src/tools/image-output-options.js`,
  read with the body, a bad value a 400 before any call): `failover: false` walks only the tier's first link (`imageLinksFor`),
  so its failure is the call's; `format` png or jpeg asks a link with `formatParams` (FLUX.2 Pro) for that body and converts
  any other answer in the image pool after the walk ends (never buying another link for a conversion). A conversion never
  fails the call (a run settled first has paid by then): a busy pool, a wait past `FORMAT_CONVERT_MAX_WAIT_MS` or an
  unreadable picture serves the model's own picture with `formatApplied: false`, its real `media_type` and `formatNote`.
  It leaves out a link whose container the converter cannot read
  (WebP). `upscale` 2, 3 or 4 resamples the served picture in the image pool (op `upscale`, bicubic, long side capped
  at `MAX_DIM`; copy says resampling adds pixels, not detail), walks only Jimp-decodable links, and like a conversion
  never fails the call (`upscale.applied: false` with a note). None changes a default call's upstream body, the drawn
  size or the price. The 402 listing leaves the three out
  (`listingOmitsInputs`, `withoutListingOmittedInputs` in src/payments.js: no room beside the prompt's bounds); every other
  surface lists them. No size input on a route: the edit routes are large-bodied, and a body-priced route reads unpaid
  bodies to quote them (the large-body gate's `bodyQuoted`), so a larger drawn size is a route of its own at its own
  price. Suite: `scripts/test-images-fast-kit.js`.
- **Pro edit** (`v1-images-edit-pro`, `POST /v1/pro/images/edits`): the edit wire on FLUX 3.1 Image at high quality and
  its 2K resolution setting (the listing's `resolution`, `quality` and `output_format` parameters; `listed.variant`
  `high_2k`), one link and no failover so a series keeps one model, its row `media.black-forest-labs/flux-3-1-image`
  REQUIRED. It joins every list `v1-images-edit` is on (metered, wallet-only, EVM/AVM validity, composite guard,
  robots gate, input aliases, sales tax, large-body routes and parsers).
- **Failover price** (`servedLinkPriceUsd`, `servedCharge` in `src/tools/llm-images-fast-kit.js`): a link with
  `priceAsTier` (the pro tier's FLUX 3 Image Klein, sold on its own at the fast tier's price) serves at that tier's
  price when it is below the list price, and the margin table holds its bound to that price too. What the buyer pays
  depends on when the rail fixes the amount. Prepaid credits settle after the answer: the handler names the lower
  price with `setActualCharge(answer, usd, req, { credits: true })` (`src/actual-charge.js`) and the credits
  final-200 debit (`X-Charged-Usd`, read by `meteredUsdOf`) takes it, once. x402 `upto` is never offered here: the
  image tiers are long-running, and `acceptsForItem` keeps upto only on a route that `chargesActualSpend`.
  x402 `exact` and the other fixed rails signed the list price before the handler ran, and settle-first settles it
  before the walk: nothing is lowered and no refund is booked (a refund row per failover would be a new owed class
  repaid on chain for a few cents); the answer's `charge` field says so and names `failover: false`. The answer carries
  `charge` only on a lowered-price link (`listPriceUsd`, `servedPriceUsd`, `basis`, `chargedUsd` when lowered, `note`),
  read from the same rail test the binder applies; a step of another answer (no paying request) names no lower charge.
- **Live speech list** (`src/speech-live-voices.js`): the upstream's speech model list, read hourly in production
  (`speechListWanted`; `OPENROUTER_SPEECH_MODELS_URL` is a test stub), bounded in bytes, entries and voices. A fresh
  read (under 6 hours old) lets `/v1/audio/speech` and the `/api/tts` backups leave out a link whose model or voice it
  no longer names, and accept a native voice it names that the table lacks; with no fresh read, an unusable voice
  list for a model, or a walk it would empty, the hand-written tables decide. Suite: `scripts/test-speech-live-voices.js`.
- **Federal contractor report** (`src/tools/contractor-report-kit.js`, `POST /v1/contractor-report`): six keyless
  reads of the USAspending.gov award search for one recipient name or UEI, totals summed in code, one synthesis
  call behind the chat gateway's settle point. No DUNS number or address is requested or kept (the source's notice
  restricts both), exclusion records are not read and the report says so, and every fetched name and description
  reaches the model inside `quotedMaterial`. A read the source refuses as malformed is our 500. Not marked cleared
  for resale. Suite: `scripts/test-contractor-report.js`; live probe leg in `scripts/test-report-probes.js`.
  Off unless `CONTRACTOR_REPORT=on` (`src/contractor-report-switch.js`): unlisted, unsold on `/reports`, a free 503
  on its route ahead of every gate, no upstream read; a markdown page names it only on a line that names the switch (the reports wiki page and
  `mcp/README.md` each carry that line, with no typed price). A name search ranks the profiles of an organization
  of exactly that name first (`recipientMatch`); a name that fits several organizations and none exactly is a 422
  with `candidates` (names and UEIs) thrown before the synthesis call, unless the input says `match: "any"` (the
  card path does: that buyer has paid). Suite: `scripts/test-contractor-report-switch.js`.
  Organizations only (`src/contractor-person.js`, whose header states the rule and its known limits): a search that
  reads as an individual (a person-shaped name with no organization of exactly that name, a record typed as an
  individual, a sole proprietor under their own name) is a 422 `individual-recipient` thrown before any award read
  on the name path and before the synthesis call on every path, its message naming no person; the card checkout
  asks the same question before it makes a payment session (`contractorPrecheck`). Records that read as individuals
  are left out of the profile, award, sub-award and `candidates` lists and counted. Recipient records are never
  merged on a name: figures cover one UEI plus the UEIs its profile links by a stated parent (`linkedUeis`), and
  other records of the same name are listed as separate, unmerged UEIs.
- **One rewrite for figures the fact-check cannot trace** (`src/report-rewrite.js`): every report kit that runs
  `checkReportGrounding` calls `rewriteUnsupported` (or `checkedReportProse`) once after its first check. The writer
  is shown its draft and the figures not found, the rewrite is checked the same way, and the text with fewer
  untraceable figures ships; never a second rewrite. It runs only when the run's spend plus `rewriteCostBoundUsd`
  fits the tier's `maxUpstreamUsd` and the report deadline has room, and a rewrite that fails is swallowed (the
  first draft is the answer; a buyer who hung up is rethrown). The `grounding.rewrite` record holds the first and
  final verdicts; `groundingNote` says how many figures could still not be confirmed and never that a report
  passed. `REPORT_REWRITE=off` turns it off. The check itself also clears a figure it can recompute from figures
  the same sentence writes (`operandDerivations`: sum, mean, difference, ratio, percent, approximation), counted in
  `derivedBy`. `scripts/report-grounding-measure.js` prints flag rates with and without that pass over labelled
  fixtures. Suite: `scripts/test-report-grounding.js`.
- **Named speech and transcription models** (`src/speech-additions.js`): newer models from providers already
  sent to, reachable only by `model` on `POST /v1/audio/speech` (`speechAdditions()`, the whole chain behind
  the named one) and on the URL transcribe routes (`sttAdditions(tier)`, `sttModelOf`; over the transcription
  wire with no speaker-label fields, never beside `diarize`, never on the multipart wire). A model is served
  and listed (`/v1/models`, the route's `model` schema property, the refusal's list) only while
  `NAMED_AUDIO_MODELS` names it (a comma list of ids, or `all`; unset: none), its private row is present
  (`speech.<id>`, `sttPerMinute.<id>`, all in `REQUIRED`) and the route's cap on it is inside
  `ADDITION_MARGIN` of the price; no default chain holds one. A model is switched on only after a
  supervised paid call proves it and measures what it bills (the listing's transcription unit differs by provider);
  the measured unit is declared on the model (`listedPer`: second, minute or hour), and the live guard
  (`scripts/test-gateway-model-ids.js`) then holds its per-minute row to the dearest listed endpoint in that unit.
  Suite: `scripts/test-speech-additions.js`.
