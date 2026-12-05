# Changelog

All notable user-facing changes to the Agent402 server and site. Package
releases are listed under the server version they shipped with; each package
carries its own version on npm.

## v2.27.0 - 2026-12-05

### 2026-12-05 (Longer video clips with sound)
Tools:
- `POST /v1/videos/generations` and `POST /api/image-animate` take `seconds`
  (4 to 10) and `audio` (true for a clip with sound). The price is per second
  of clip, at a silent rate or a sound rate, and the 402 quotes it from the
  body before anything is paid; a request that names neither is the same
  4-second silent clip at the same price.
- Both video routes have a second model, Grok Imagine Video 1.5 Lite, tried
  only when the first refused the request before making anything, and the one
  that makes 5, 7, 9 and 10 seconds.

### 2026-12-05 (Scripts and jobs)
Site:
- `/docs/scripts` has examples to copy in curl, Python and Node for paid calls
  from a plain script, with a credits key or a wallet.
Surfaces:
- Each `/api/find` result carries the tool's output schema and a sample answer,
  and links that tool's part of `/openapi.json` (`?tool=<slug>`).
Tools:
- While pages are left, `site-crawl` answers a `cursor` that the next call
  continues from, at the same price per call.
Packages:
- agent402-client 0.14.0 takes `maxTotalUsd`, a spending limit for one job,
  prices a list of calls with `estimate` and returns the running total with
  `callWithSpend`.
- agent402-mcp 0.21.0 ends each delivered paid answer with what the session has
  spent, and `payment.info` prices a list of calls without paying.

## v2.26.0 - 2026-12-05

### 2026-12-05 (BNB Chain)
Payments:
- On a server that sets `BNB_RAIL=on` and names its token in
  `BNB_PAYMENT_TOKENS`, x402 payments are also accepted on BNB Chain.
Packages:
- agent402-mcp 0.20.1, agent402-model-provider 0.8.1 and the adapter packages
  read the token such a server offers.

### 2026-12-05 (Credits for personal use)
Payments:
- On a server that sets `CREDITS_PERSONAL_US=on` while it sells credits, buyers
  in the US with a card issued there can buy credits for personal use.

### 2026-12-05 (Weather page)
Site:
- `/weather` shows what an agent can do with the weather tools, starting with
  ranking up to 50 sites by weather risk in one call.

### 2026-12-05 (Answers with their data)
Tools:
- When a data source answers without its data, 40 tools, among them
  `weather-alerts`, `vehicle-recalls`, `wallet-balance` and `whois`, return an
  uncharged 502 instead of an empty or zero result.
- `l2-gas-comparison` is not charged when no requested chain answers.
- `weather-window` names the weather limit that ruled out the most daylight
  hours, not the night.

### 2026-12-05 (Long request paths)
Server:
- A request path longer than 4,096 characters is answered 414; the query
  string is not counted.

### 2026-12-05 (Site crawl)
Tools:
- `site-crawl` takes `sitemapFirst`: it then reads the pages the site's sitemap
  names before the ones the start page links to, within the same limits and at
  the same price.
- The `site-crawl` description states the size limit the tool holds: 4 MB in all.

### 2026-12-05 (A setting removed)
Server:
- The `DELIVERY_GUARANTEE` setting, off by default, is gone.

### 2026-12-05 (Signed offers moved to the body)
Payments:
- On a server that sets `OFFER_SIGNING_KEY`, the signed offer moved from the
  `Agent402-Offer` header, which is no longer sent, to `signedOffer` in the
  402's JSON body.

### 2026-12-05 (Verifier packages)
Packages:
- agent402-client 0.13.2 and agent402-receipt-verify 0.1.3 read a signed offer
  from the 402's body in their examples.
- agent402-receipt-verify 0.1.3 checks a whole spend report offline
  (`check-report`, `verifyReport`): every receipt, repeated calls, totals by day
  and by route, and what no receipt proves.

### 2026-12-05 (A second signature on receipts)
Payments:
- On a server that sets `RECEIPT_PQ_SIGNING_KEY`, the receipts it keeps carry a
  second, post-quantum signature (ML-DSA-65), which `POST /api/receipts/verify`
  answers beside its verdict. The receipt itself is unchanged.

### 2026-12-05 (Solana payment check)
Payments:
- On a server that sets `SVM_STRUCTURE_CHECK=refuse`, a Solana transaction that
  cannot pay the call is refused before it is sent for verification, and the
  answer says what is wrong with it.

### 2026-12-05 (Second opinion)
Tools:
- `second-opinion` asks several companies' AI models one question and returns
  one AI-generated answer that says where they disagreed.

### 2026-12-05 (Second opinion from a chat app)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, an app signed in at /mcp/credits sees `second.opinion` by name.

### 2026-12-05 (Reusable media and a launch check)
Tools:
- New: `licensed-media-search` finds photos and videos on Wikimedia Commons and
  returns each with its license, author and a credit line to paste.
- New: `launch-check` reads a website before it goes live and answers ready
  true or false (null when a blocking check could not be made), with each
  check, what was found and how to fix it.

### 2026-12-05 (Coin price alerts)
Tools:
- On a server with its market data key (`COINGECKO_API_KEY`) set, `coin-alert`
  sends a signed POST to your URL when a coin's price crosses a level you set.

### 2026-12-05 (Lightning refund claims)
Payments:
- On a server with Lightning payments on, a refund claim also needs `offerProof`,
  a value from the buyer's own 402: the MPP challenge id, the x402
  `extra.refundToken` or the L402 macaroon. The preimage alone claims nothing.

### 2026-12-04 (SQL guard)
Tools:
- `sql-guard` reads a statement with PostgreSQL's own parser, judges what
  would run, and blocks text that does not parse.

## v2.25.0 - 2026-12-04

### 2026-12-04 (Where an AI company does not serve)
Gateway:
- Unless `PROVIDER_REGIONS=off`, OpenAI and Anthropic models are not served to
  a buyer whose known location the company that makes the model does not
  serve. Another company's model answers where one can; a call that needs one
  of theirs is refused before payment.
Server:
- The language model, embedding, transcription and GPT Image tools also run on
  `OPENROUTER_API_KEY` alone, with `OPENAI_API_KEY` as the fallback.

### 2026-12-04 (Unusable outside answers)
Router:
- On a server with `DELIVERY_GUARANTEE=on`, a buyer is not charged when an
  outside seller was paid and its answer was empty, an error, a payment
  challenge, or held none of the promised fields. It applies within limits,
  and only to a seller whose earlier sales here earned enough to cover it. A
  Tempo transfer already sent is recorded as owed.

## v2.24.0 - 2026-12-04

### 2026-12-04 (Pictures and videos from a chat app)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, an app signed in at /mcp/credits sees `image.create` and
  `video.create` by name and is listed five prompts. A tool that takes minutes
  answers with a private link where its result appears.

### 2026-12-04 (Tool fingerprints)
MCP:
- Every listed tool carries a fingerprint of its definition, also published at
  /mcp/fingerprints.json, so a client can tell when a tool it approved changed.
Tools:
- `onchain-sql` refuses a query the query service cannot run before sending it.
- `sol-price` reads USDC again.
Site:
- /start opens with Add to Claude on a phone.
Packages:
- agent402-mcp 0.20.0 lists each tool's fingerprint.

### 2026-12-04 (Skill packs as connector skills)
MCP:
- On a server that sets `MCP_SKILLS=on`, the hosted connector advertises the
  MCP Skills extension in every initialize and server/discover answer, so a
  host that loads skills from MCP servers lists every skill pack without
  declaring the extension first; server.describe names them under workflows.

## v2.23.0 - 2026-12-04

### 2026-12-04 (Credits answers say what was charged)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, each answer paid from credits at /mcp/credits says what was charged
  and links to the balance page.

### 2026-12-04 (Who a receipt paid, and steadier lists)
Payments:
- Signed receipts name the address paid (`payTo`) for wallet payments, and
  agent402-client 0.13.1 and agent402-receipt-verify 0.1.2 type it.
Discovery:
- Seller-written names, addresses and descriptions are checked once and served
  the same way on every public list.
Tools:
- `flood-outlook` and `climate-risk-report` rate a river by its median forecast
  and report the highest model run on its own.
Site:
- Every breadcrumb starts at Home, the docs, blog, guides, reports, integrations
  and changelog pages have one, and the setup steps match Claude's current
  buttons.
Packages:
- agent402-mcp 0.19.3 applies the same seller checks.

## v2.22.2 - 2026-12-04

### 2026-12-04 (Image limits and seller text)
Tools:
- The image, PDF and OCR tools use less memory on damaged PNG and JPEG files.
- `crypto-global` reads turnover from the largest coins when the source reports
  no whole-market volume, and names which it used in `turnoverBasis`.
Discovery:
- Seller names and addresses in `sellers.list` are checked as they are served,
  and one that reads as an instruction is replaced or left out.
Privacy:
- The public settlement index notice can cover Solana, and says the index also
  reads payments from other public chains.
Packages:
- agent402-mcp 0.19.2 applies the same seller checks.

## v2.22.1 - 2026-12-03

### 2026-12-03 (Spend caps across both wires, and private links)
Payments:
- A request that sends `X-Payment-Offers: x402` gets a 402 with no MPP
  challenges.
- agent402-structured-tools 0.4.1, agent402-stream-tools 0.4.1,
  agent402-dev-kit-tools 0.3.1 and agent402-runner-tools 0.3.1, and for Python
  agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1, sign
  each x402 payment through the client the buyer passes, from the same 402 the
  spend caps priced, and refuse a 402 whose payment options cannot be read while
  a cap is set.
Privacy:
- Report and answer links send no referrer, and analytics drop their paths.
Packages:
- agent402-mcp 0.19.1 cleans, caps and screens seller names in `sellers.list`
  as the hosted connector does.

## v2.22.0 - 2026-12-02

### 2026-12-02 (Signed purchase receipts and clearer quotes)
Payments:
- A route-and-execute answer whose person-data check cannot read it to the
  end is withheld and answered 502, so an x402 buyer is not charged (a Tempo
  push payment is final before the call and is booked as owed).
- A wallet this server blocked is refused on MPP sessions, Tempo and
  subscriptions as on x402; a blocked wallet's Tempo push that landed and was
  never served is booked as owed and repaid after on-chain proof.
- Report products read names, titles and links taken from filings and
  fetched pages as quoted data, never as evidence for their figures, and the
  Sources list escapes them.
- While this server signs receipts, the receipt on a route-and-execute call
  that bought from an outside seller also carries `purchaseReceipt`, a signed
  record of that purchase (seller URL, price, chain, settlement transaction,
  request and result digests, and no payer) that `POST /api/receipts/verify`
  checks.
- A metered /v1 quote is the request's worst-case usage at the route's metered
  price plus a fixed part for its one settlement; a request with almost no
  model work is quoted at the route's listed starting price.
- An `upto` payment settles the usage plus that same fixed part, never more
  than the quote the buyer signed.
- The 402 of a route quoted from the request states what the quote read from
  the caller's own request (its size, its output cap and the tool's own quote
  basis, such as a character count or a tier), and no rate or cost.
- A Tempo payment whose sender rests on an account's original key is accepted
  only while that key is live and is refused before payment once the account
  has retired it, and every Tempo challenge carries a nonce bound into the
  challenge.
- A request to a retired route answers its 410 without reaching the Tempo
  relay, and the Algorand accept carries the four exact-scheme fields and no
  `extra` tag.

### 2026-12-02 (Returning-wallet minimum price)
Payments:
- On a server that sets `RETURNING_WALLET_PRICE=on`, a returning wallet's
  quote never goes under `RETURNING_WALLET_MIN_PRICE_USD`, and a route listed
  at or under that minimum is quoted at its list price.

### 2026-12-02 (MPP session payments)
Payments:
- On a server that sets `TEMPO_SESSION_OPERATOR_KEY` (with a Tempo receiving
  address, `MPP_SECRET_KEY` and a durable store), a 402 can also offer an MPP
  session on Tempo: the buyer deposits once into a channel and pays each call
  with a voucher.
- On such a server, a call's price is held on its channel before the route
  runs, kept on a final 200 and credited back on any other answer; caps on
  unsettled spend per channel, per wallet and in total leave the session offer
  out of a 402 instead of refusing the call.
- On such a server, each kept call carries a signed receipt,
  `/api/mpp/session/<channelId>` states a channel's totals and
  /guides/mpp-sessions explains the flow; sessions are not offered on
  identity-bound, metered, long-running or model-backed routes.

### 2026-12-02 (Signed offers)
Payments:
- On a server that sets `OFFER_SIGNING_KEY`, a 402 that carries PAYMENT-REQUIRED and has room in its headers also carries `Agent402-Offer`, a signed record of the quote
  (the resource, the method, issue and expiry times, and one digest per accept
  over its scheme, network, asset, payTo and amount); the 402's other headers
  and its body are unchanged.
- On such a server, the offer keys are published as a JWK Set and a did:web
  document, and `POST /api/offers/verify` checks an offer for free;
  agent402-client and agent402-receipt-verify export `verifyOffer`, which
  refuses an accept whose two price fields disagree (`amount_fields_disagree`),
  a 402 that names no resource (`resource_missing`), input it cannot read
  (`binding_unreadable`), and an accept asking for a longer payment window than
  the offer signed (`timeout_too_long`).

### 2026-12-02 (Lightning payments)
Payments:
- On a server that sets `MPP_LIGHTNING=on` with its wallet service, an MPP
  challenge on this server's own tools can also offer a Lightning invoice; the
  invoice is paid before the call runs, a failed call is owed back in sats on
  the buyer's claim, and Lightning is not offered on identity-bound routes,
  routes that buy from outside sellers or long-running routes.
- On a server that sets `X402_LNBTC=on` or `L402=on`, the same invoice also
  answers the x402 exact scheme on lnbtc (on requests with no body) or an L402
  challenge; each switch is off by default.

### 2026-12-02 (Weather and climate tools)
Tools:
- New: degree-days, weather-anomaly, forecast-skill, seasonal-outlook,
  solar-forecast, solar-history and wind-power-forecast answer heating,
  cooling and growing degree days, a past stretch against the 1991-2020
  normal, how one date's forecast moved across recent runs, weekly and monthly
  outlooks, solar PV energy ahead and from satellite history, and wind power
  for a turbine curve you can tune.
- New: marine-forecast (sea state and safe-to-sail windows; not for
  navigation), flood-outlook (a river's forecast discharge rated against its
  own return levels; not an official warning), air-quality-forecast (AQI and
  pollen), elevation-profile (terrain heights and a path's climb) and
  forecast-accuracy (the day-ahead forecast at a place against the
  reanalysis).
- New: climate-projection answers, for each year from 1950 to 2050, the median
  and range across seven high-resolution climate models of one measure at a
  point on land.
- New: climate-risk-report is a site climate risk report written by code: the
  12 most recent complete calendar months against the 1991-2020 normal with
  degree days (its summary names the months), the 30-day river flood outlook
  and the 2041-2050 projection. Information only, not an engineering,
  insurance or investment assessment.
- Every new weather tool is wallet-only, carries its data license and source
  credit in each answer, and lists its price in /api/pricing.
Skill packs:
- New: skill-energy-weather runs degree days, the weekly seasonal outlook, a
  solar PV forecast and a wind power forecast for one place, and
  skill-marine-weather runs the marine forecast, the daily weather and sun
  times for one point at sea; both are wallet-only and priced from their
  steps.
Router:
- /api/find sends frost, wave height, surf and pollen questions to the weather
  tool that answers them.

### 2026-12-02 (Site climate report and weather watch)
Reports:
- On a server that set `WEATHER_CARD_PRODUCTS=on` (removed in v2.23.0), the site
  climate risk report was sold by card on /reports, and a weather watch monitor
  on /monitors read the forecast once a day and mailed a report for each new day
  that met its place and rule.

### 2026-12-02 (Seller reputation detail, people-data checks)
Router:
- /api/reputation, /api/index?seller= and the seller card give a verdict and
  one word per metric (high, medium, low or not-enough-data), with no score,
  sample size or count.
Tools:
- New: seller-reputation (`GET /api/seller-reputation`, wallet-only) answers
  the measurements behind that summary over a rolling 30-day window: each
  metric's score, sample and method, paywall latency buckets, each route's
  price comparison and router outcome, and the day-by-day history, where
  delivery is a word only on a day with enough calls to score; no field
  counts payments, buyers or settlements.
Router:
- Route-and-execute screens outside listings and answers for a person's data:
  a listing whose outputs hold people data is refused, and an answer carrying
  contact details the request did not supply is withheld and the call
  answered 502.
- /api/find puts the web answer first when the listed tools only touch a
  question in passing, and maps more task words to the tools that answer them.

### 2026-12-02 (Solana tools read the chain)
Tools:
- sol-price computes each price from a pool account on chain, converted
  through SOL or a dollar stablecoin; `priceChange24hPct` is null, a mint it
  cannot price is listed under `missing` with `missingWhy`, and a chain lane
  that answers nothing is a 503.
- sol-token-pairs, sol-token-search and sol-trending answer ranks, shares,
  deviations, bands, ratios and flags computed here; the pair index's own
  price, liquidity, volume, market cap, boost amount and profile text are
  withdrawn.
- exchanges measures each venue on its normalized volume where the source
  gives one and on its reported volume otherwise; the volume inflation column
  and a list row's centralized flag are withdrawn.
- coin-price-by-contract waits a minute after a refused coin list read and
  answers the price with its check unavailable meanwhile.

### 2026-12-02 (Solana token safety from the chain)
Tools:
- On a server that sets `RUGCHECK_TOOLS=on`, sol-token-safety reads a mint's
  decimals, supply, authorities, name and symbol and the ten largest accounts'
  share from the chain; holderCount, launchpad, devBalancePct and devMints are
  null with a reason in `nullReasons`, and each answer carries its source
  credit.
- On a server that sets `RUGCHECK_TOOLS=on`, token-brief reads the computed
  Solana pair rows and answers an upstream outage as an outage.

### 2026-12-02 (Federal contractor report)
Reports:
- On a server that sets `CONTRACTOR_REPORT=on`, contractor-report writes one
  cited, model-backed report of a company's US federal awards from public
  award records: obligations by fiscal year and award type, the awarding
  agencies, the largest prime awards and sub-awards and the recipient profiles
  the search matched.

### 2026-12-02 (Tool fixes)
Tools:
- transcribe and v1-audio-transcriptions take `format: "srt"` and add a SubRip
  document cut from the word timings, at the same price; it cannot be combined
  with a named model.
- text-chunk bounds its chunk count and total output before it builds any
  chunk, and the HTML tools refuse a document nested past 512 levels before
  parsing it.
- The tools that fetch a caller's URL state their fetch size cap in their
  descriptions, and domain-availability states its reserved-name caveat.
- The Treasury yield tools read the rate archives that replaced the published
  CSV file.
Gateway:
- On the nano chat tier, a named model whose input leaves no room for an
  answer at the tier's price is served by the tier's default model and named
  in `agent402_model_substituted`; `model_fallback: false` returns the error
  instead.
- The /v1 chat routes estimate an image input by its model family's published
  sizing rule, and a model that reads images in patches gets the image at high
  detail, sized from the picture.
- The speech routes read the provider's live voice list and leave out a model
  or voice it no longer names; with no fresh read, the built-in tables decide.

### 2026-12-02 (Lower prices)
Pricing:
- evm-rpc, tx-simulate, perp-funding, perp-funding-screener,
  edgar-company-facts, edgar-insider-trades, edgar-13f-holdings, image-ocr,
  sanctions-name, wallet-positions, wallet-pnl and meta take a lower list
  price.
- search, search-news, transcribe, v1-audio-transcriptions, x-user-tweets and
  x-users-lookup take a lower list price, and summarize carries its own list
  price, lower than before, fitting each call to it on every fallback model.
- filings-brief and the skill packs built on these tools follow their parts;
  /api/pricing lists every price.
Tools:
- x-search-recent returns up to 10 posts per call with each author's id in
  `authorId`; the author's name, username and verification are no longer
  expanded (x-users-lookup resolves the ids).

### 2026-12-02 (Retired preview route)
Gateway:
- The preview chat route v1-chat-ox is retired and answers 410 naming v1-chat.
Tools:
- exchange-rates answers per 1 USD by default; a btc base is refused with a
  400 that says to use base=usd.

### 2026-12-02 (Report fixes)
Reports:
- Report calls ask a model whose reasoning cannot be turned off for its lowest
  effort, so such a model no longer refuses a report call.
- A title the model writes is no longer printed twice, share counts carry
  thousands separators, and a placeholder written inside a code span is kept
  as written.
- The company dossier reads revenue from the concept with the latest period,
  so a company that moved to a newer concept no longer shows an old year as
  current.
- The research citation audit no longer reads a citation marker such as [12]
  as a number to verify.
- The insider report reads each insider's holding from the latest trade, names
  each distinct buyer and seller with their counts, and keeps the prompt's
  block names out of its prose.

### 2026-12-02 (Spend caps, connector and packages)
Packages:
- agent402-mcp 0.19.0 and agent402-client 0.13.0 check and reserve each paid
  call against the spend caps in one step and hold it until its outcome is
  booked, and a call whose outcome is unknown (no answer, a redirect, or a 5xx
  that does not say `charged: false`) counts against the caps; earlier
  versions could let calls made in parallel each pass against the same
  remaining budget, so upgrading is recommended.
- agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1 for
  Python check and record each spend against the daily limit under one lock,
  so tool calls on several threads cannot each pass against the same total;
  both ship type information (py.typed).
- agent402-structured-tools 0.4.0, agent402-stream-tools 0.4.0,
  agent402-dev-kit-tools 0.3.0 and agent402-runner-tools 0.3.0 hold the spend
  caps to the amount a call's own 402 quotes (x402 and MPP), read before the
  payment fetch runs, instead of the catalog price, and take a new
  `x402Client` option (the @x402/core client the payment fetch wraps) that
  holds them to the amount signed, counting every payment one call signs.
  agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1 for
  Python do the same through `x402_client`, and with it drop a payment option
  that asks to stay valid for more than a day.
- agent402-mcp 0.19.0: `--help` prints usage and exits, `--version` prints
  the version and exits, the local search states how many tools matched
  beside the rows it returns, and a call that puts the tool's inputs beside
  the slug runs with them.
- agent402-client 0.13.0: every named error extends `Agent402Error` and
  carries a stable `code`.
- agent402-tollbooth 0.14.0: `agent402-tollbooth init` writes a config file
  that boots (fresh secret and admin token, owner-only permissions),
  `--config` starts the gate from it, `TOLLBOOTH_LIST_PATHS` serves
  /.well-known/x402 naming those paths at the gate's price, and the init
  subpath ships type declarations.
- New: agent402-receipt-verify 0.1.1 checks this server's signed receipts
  offline against a pinned key document; earlier keys keep verifying, and a
  changed key is refused on refresh.
- agent402-action-provider 0.4.0, agent402-stream-tools 0.4.0,
  agent402-messages-tools 0.4.0, agent402-actions-plugin 0.5.0,
  agent402-dev-kit-tools 0.3.0, agent402-structured-tools 0.4.0,
  agent402-function-tools 0.4.0, agent402-runner-tools 0.3.0,
  agent402-function-calling 0.4.0, agent402-agent-loop-tools 0.4.0,
  agent402-worker-functions 0.2.0 and agent402-model-provider 0.8.0 require
  Node 22 or later, as every published package now does, and
  agent402-function-calling adds `agent402Toolkit` beside `agent402Tools`.
MCP:
- The hosted connector's cacheable results under protocol 2026-07-28 carry
  `ttlMs` and `cacheScope`, an unknown prompt name answers -32602, and a query
  with no match is echoed as one quoted string.

### 2026-12-02 (Job-done email to the paying balance)
API:
- On a server that sets `JOB_NOTIFY=on`, a job-done email goes only to the
  email on the card-credits balance whose key pays the call; any other
  address, or a call paid another way, is a 400 before the job runs.

### 2026-12-02 (Credits for EU and UK buyers)
Credits:
- On a server that sets `CREDITS_SALES=on`, an EU or UK credits purchase with
  no confirmed VAT number is issued its credits as a consumer sale, with VAT
  inside the price; a business whose VAT number is confirmed is treated as one
  from then on.
- On a server that sets `CREDITS_SALES=on`, a key's balance and a buyer's
  daily purchases are capped in code, and a setting can only lower those caps.

### 2026-12-02 (Guides, pages and terms)
Site:
- New guides: paying for an API without signing up, verifying signed receipts,
  x402 seller reliability, charging AI crawlers, a USDC model gateway, x402
  and MPP compared, x402 facilitators, self-hosting an x402 tool server and
  weather for agents.
- New pages: /search lists tools, guides and docs from a form that works
  without script, /refunds prints the refund clauses of /terms, /support lists
  where each kind of question is answered, and
  /sec-filings-and-crypto-stats-for-claude shows how to read SEC filings and
  computed crypto statistics in Claude through the hosted connector.
- A tool page runs its published example from the browser: a proof-of-work
  tool solves its challenge in the page and shows the answer, and any other
  tool shows the route's 402 quote.
- The home page and /start open with what the service does for you and a New
  here? path of three steps beside the button that adds it to your agent, and
  the Works on phone filter leaves out calls that run too long for the phone
  connector.
- Tool pages link the guides that name their route; a tier variant's page and
  the thin chain and entity pages name their parent page as canonical.
- /blog.xml is an RSS feed of the blog, every page links a web app manifest,
  pages whose text this server writes send Last-Modified, the footer links the
  source tree of the running build, and /api/pricing names its canonical
  address in a Link header.
- Pages and package READMEs show the wallet setup command and never put a key
  on a command line, and the README's reference sections moved to the wiki.
- /terms sends an unresolved dispute to the state and federal courts in North
  Carolina or to small claims, and keeps the class waiver as far as the law
  allows.
- /trust names which chain nodes receive a wallet address or a transaction id
  and prints the operator session limits, and /trust and /privacy print one
  sentence on how a personal data breach is handled.
Privacy:
- /privacy says what a payment facilitator receives and that it may use what
  it settles in its own analytics and data products, that a model call carries
  a keyed id derived per buyer and no wallet or identity, that the sales
  ledger keeps each sale's country and first-level region for tax records, and
  that report and monitor checkouts collect a billing address and a business
  tax ID.
Monitors:
- A monitor's manage link opens the billing portal again and expires after 30
  days, when it offers to mail a fresh link to the address on file; each
  subscription gets a yearly email naming the monitor, its price and period,
  and how to cancel.
Site:
- /terms and /privacy are dated 2026-12-02.

### 2026-12-02 (Operations and safety)
Safety:
- An image or video request refused for depicting a minor is recorded
  privately for review, a reported event blocks the paying wallet, and /terms
  and /privacy say what is kept and what is done.
Operations:
- An operator wind-down switch stops new credit and monitor sales while keys
  already issued keep paying for calls, and a wind-down run refunds each
  unspent balance and each unused monitor period.
- The Stripe webhook verifies a delivery with either of two endpoint secrets
  and applies an event once when two deliveries arrive together, and the
  pinned Stripe API version moves to the installed SDK's release.
- Operator views add tax and payout records.
- The Stellar facilitator gains `FACILITATOR_RELAY_ONLY` (off by default): it
  settles only a buyer-signed transfer to the requested payTo, never one from
  or to its own wallets or a screened address.
- Operator routes for money, alerts, credits, monitors and the marketplace
  moved from the server file into their own modules, unchanged.

### 2026-12-01 (Computed market answers)
Tools:
- Crypto-market, crypto-trending, crypto-global, coin-profile,
  coin-categories, global-defi, exchanges, exchange-tickers, exchange-rates,
  coin-search, rwa-markets, rwa-asset and rwa-issuer answer figures computed
  here (shares, ranks, percentiles, ratios, bands and flags) and state each
  formula in `method`; the price, market cap, volume, supply and
  percent-change fields they returned are withdrawn, and each answer names
  them in `withdrawn`.
- Crypto-price and price-coingecko keep the price and add `ageSeconds`,
  `agreement` and `referenceChange24hPct` (a 24h change computed from the
  second source); their 24h change, volume and market cap fields give way to
  bands and a turnover ratio. coin-price-by-contract keeps the price with
  `stale`, `move24h` and, for a token of a coin the second source lists,
  `divergencePct`.
- Exchange-rates answers fiat and commodity crosses per 1 USD by default, each
  fiat row checked against the reference rate; `perBtc`, the crypto rows and
  the BTC base are withdrawn. coin-profile no longer returns a description,
  and rwa-markets takes `q` to find an asset by name or symbol and rwa-issuer
  takes `name`.
- rwa-list and rwa-issuers are retired and answer 410 naming rwa-markets and
  rwa-issuer.

## v2.21.0 - 2026-12-01

### 2026-12-01 (Unclaimed refunds)
Refunds:
- An owed refund not repaid within three years is reported and paid to
  North Carolina's unclaimed property program, where the owner can claim it;
  /terms says so in its refund section.
- /api/refunds/lookup reads `remitted` for an amount reported that way, says
  where the owner can claim it and that the owner can write to us for the
  report reference; the OpenAPI document, /llms-full.txt and the FAQ list
  `remitted` among the refund statuses.
- A refused resend of a payment whose refund was reported that way reads
  `remitted` in `refund.status`, never `owed`.
Privacy:
- /privacy keeps the record of an amount reported as unclaimed property for
  five years after the report, and says that no AWS Marketplace buyer id is
  written to any store or log: the ids of the last ten sales stay in the
  server's memory, until later sales replace them or it restarts.
Operations:
- An operator report lists the owed refunds presumed abandoned by the
  unclaimed-property cutoff being prepared or filed, with counts and totals
  and no payer address (a refund blocked under a sanctions hold is listed
  apart, labeled as blocked property that is not remitted to the state, and
  left out of those totals), and the unspent prepaid credit balances with no
  activity for three years by that cutoff, as counts and totals with each
  key's id; a refund or a credit balance reported to the state is recorded
  as remitted with its report reference, and a remitted balance can no
  longer be spent.
- From July 1 a refund that report lists is held by the refund job until it
  is recorded as remitted, and the `unclaimedReport` word on
  /api/gateway-status reads due while a listed refund or credit balance
  waits, and overdue once the November 1 due date of the earliest report
  that listed one has passed; the status probe and the heartbeat page on
  both.
Site:
- /terms and /privacy are dated 2026-12-01.

## v2.20.0 - 2026-11-30

### 2026-11-30 (Credits by code)
Credits:
- On a server that sets `CREDITS_SALES=on`, buying a credits pack takes a
  six-digit code emailed to you, and the thanks page shows the new key once.
Site:
- On a server that sets `CREDITS_SALES=on`, prepaid credits are linked across
  the site, and a 402 body names the credits page in `cardCredits` on routes a
  credits key can pay.

### 2026-11-30 (Revenue by payment source)
Revenue:
- An operator view breaks sales down by payment source; the public pages show
  totals only.
- AWS Marketplace sales now count in public totals; no public reader returns
  an AWS sale's payment id or buyer detail.
Index:
- A route listed by an outside seller is no longer read as a personal-data
  product because a phrase crosses a comma or a list break, and a route the
  router cannot buy carries no `executeVia`.
- While the database-backed directory is still filling after a restart,
  /api/index/tools and /marketplace/tools answer warm-start with a retry,
  not a partial total marked ready.
API:
- A refused job-done notice URL answers in full sentences.
Operations:
- The scheduled marketplace presence check buys a browser-session listing
  with a session it opens and closes in the same call, and a route that
  cannot be bought there no longer keeps its issue open.
- The Solana seller board's rebuild stops at its time bound, keeps what it
  counted and works in small pieces, so a busy wallet's backlog no longer
  holds the server.
Site:
- /terms, /privacy and the DPA are dated 2026-11-30 and, with /company,
  NOTICE, the CLA and the package license files, name Havok Holdings LLC
  (formerly CardHavok LLC).

## v2.19.0 - 2026-11-29

### 2026-11-29 (Wallet tools, browser sessions, one-command setup)
Tools:
- New: wallet-positions returns an EVM address's balances on Base, Ethereum,
  Arbitrum, OP Mainnet and Polygon, its Aave v3 position and its Uniswap v3
  positions; a chain it could not read is listed with its state, never as
  empty.
- New: wallet-pnl returns an address's realized and unrealized profit and loss
  per token over a recent window, on an average-cost basis; a lot it cannot
  price is null with the reason. Information only, not investment advice.
- New: token-top-traders lists the most active traders of a token by volume
  over a recent block window on Base or Ethereum. Data only, not a rating or a
  recommendation.
- New: browser-session runs a paid multi-step browser session, one paid step
  at a time; a session belongs to the wallet that opened it, lasts at most ten
  minutes, never types into a password, one-time code or payment card field,
  reads robots.txt before every page and does not solve CAPTCHAs or get past
  bot detection.
- Cert-transparency asks the certificate log again when it returns an empty
  list, and answers 502 rather than an empty result when that list may not
  have been finished.
- Chain tools on a server with a keyed RPC lane read from it and from each
  chain's own public endpoint; the raw relays read only the chain's own
  endpoint and answer 503 with Retry-After when it refuses.
Router:
- /api/find and the connector's catalog.find mark a weak match when the top
  result does not cover the thing asked for, and tasks this server does not
  sell point to an indexed outside seller when there is one.
Packages:
- Agent402-mcp 0.18.0: `npx agent402-mcp init` sets up Claude Code, Codex,
  Cursor and OpenCode in one command, shows each config change before writing
  it, can create a local spending key and ends with one free test call.
- New: agent402-worker-functions for JavaScript and Python gives a GAME agent
  this server's search, find and call functions and one function per flagship
  tool. The JavaScript package pays through agent402-client under its spend
  caps; the Python package pays through the caller's own x402 fetch, with its
  ceilings checked against listed prices. Proof-of-work tools run free in
  both.
Site:
- The stop link in a job-done or follow-up email and the unsubscribe link in a
  free alert email open a confirm page; a mail app's one-click unsubscribe
  still works.
Operations:
- A slow unpaid request body is cut only when another request needs its
  room, so a large connector message on a slow link completes.
- The model price check waits one more run before it pages on a cost row
  that only sits too high, and pages on every other result at once.

### 2026-11-29 (Stock token prices, inline images, phone filters)
Site:
- /start's phone card has an Add to Claude install link, a copy button for the
  connector address, a QR code, the first prompt that checks the connection
  and a captioned video of the phone steps.
- /tools filters for free tools, paid tools and tools that work on a phone;
  the filters work from the page address with no script.
- Google Analytics counts the steps of the phone setup on /start, never what
  was copied, and sends nothing after analytics consent is withdrawn.
Tools:
- New: stock-token-price returns a listed tokenized-stock token's price on
  Robinhood Chain from this server's own reads of its USDG pools; a 24-hour
  figure the stored bars do not span is null with a reason. A token price, not
  an exchange price; information only, not investment advice.
- New: stock-token-history returns daily UTC open, high, low, close and volume
  for a listed tokenized-stock token, and says partial with the reason when
  the stored bars cover fewer days than asked. A token price, not an exchange
  price.
- Image, OCR and barcode tools take an image inline, as a data: URL or base64,
  as well as by URL, and images-to-pdf takes a list of inline images; nothing
  is fetched for an inline image.
- us-macro-series reads its Federal Reserve Board H.10 exchange-rate and
  H.15 interest-rate series from each release's own XML file, read as a
  stream, as it reads H.6.
Index:
- A seller whose documents are unchanged since the last crawl keeps its listed
  routes and labels without a new parse or a new stored row.
- A route whose own 402 requires the x402 payment-identifier extension in a
  shape the router's buyer cannot fill carries `unfillableExtension` and reads
  `extension_unsupported`, so the router does not buy it; nothing counts
  against the seller.
Router:
- A purchase from an outside seller whose 402 declares the x402
  payment-identifier extension carries one id of its own on every resend; a
  declaration this buyer cannot satisfy is refused before anything is signed.
Operations:
- A seller board rebuild that reaches its time bound stops at its next
  checkpoint and keeps its cursors and its published board.
- The scheduled marketplace presence check also buys, once per absence and
  under its own run cap, a listed route priced above the keep-alive ceiling
  and a hosted connector listing that dropped out.

### 2026-11-29 (HEIC photos)
Tools:
- On a server that sets `HEIC_DECODE=on` (off by default), the image tools,
  image-ocr, barcode-decode and images-to-pdf read HEIC photos; with it off a
  HEIC photo answers 415, uncharged, and image-exif reads its EXIF either way.

### 2026-11-29 (Pay in CASHCAT on Robinhood Chain)
Payments:
- On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the 402 of a
  flat-priced route on Robinhood Chain can also carry an accept in CASHCAT,
  paid through Permit2 at the chain's own pool prices; with no trusted price
  that accept is left out while every other accept stays offered.
- The CASHCAT accept is offered only on routes priced at least
  `ROBINHOOD_CASHCAT_MIN_PRICE_USD`, and is left out for a while when its
  failed settles cost too much gas; USDG stays offered, nobody is refused, and
  the cashcatQuote word on /api/gateway-status reads paused while every 402 is
  without it.

### 2026-11-29 (Job-done notices)
API:
- On a server that sets `JOB_NOTIFY=on`, an async job or a connector task can
  name an https URL for one signed POST, and an async job paid with a
  card-credits key can ask for one plain message to that balance's email, sent
  when it ends; the notice names the job and its final status, never the result.

### 2026-11-29 (Credits spend view)
Site:
- On a server that sets `CREDITS_SALES=on`, a credits key holder can read the
  key's balance, today's spend against its limits, its latest activity and
  each connected app's day at /credits/spend.
- On a server that sets `CREDITS_SALES=on`, /credits/spend links a wallet
  payer to the my-usage tool, which reads that wallet's own paid calls,
  receipts and refunds.

## v2.18.0 - 2026-11-28

### 2026-11-28 (Shorter pages, clearer answers)
Site:
- Tool pages are shorter: a short lead, one line per fact under "Errors and
  behavior", and related tools and skill packs as linked names.
- A tool page's lead ends at a sentence or clause boundary, and on a phone an
  address in its parameter table breaks at the line's end.
- Skill pack pages list their tools in a table with each tool's route; the
  full pack text is still served to agents by the API and MCP.
- Skill pack prompts state each pack's budget as its listed price and each
  tool's proof-of-work eligibility as listed.
- /changelog shows the 30 most recent entries, with older entries at
  /changelog/archive, and /docs/api is a short index of the API references.
- Long pages such as the changelog archive bind their line wraps in short
  turns, on first load and on resize, so the page stays responsive while it
  finishes.
- The home page, /sell and /docs open with short answers and keep detail one
  tap away; /status shows rails in a table; the Transactions page (/revenue)
  leads with its figures.
- /privacy and /terms open with a summary and a jump list and are dated
  2026-11-28; the full text below them is unchanged and governs.
- Two new pages: SEC Form 4 insider trades by API at /insider-trades-api,
  and a guide to agent-to-agent payments over x402 at
  /guides/agent-to-agent-payments, whose sample sets a per-call ceiling.
- A new page at /crypto-history-stats-api covers the routes that answer a
  coin's history as computed figures, not a price series.
- /company lists the official Agent402.tools packages and endpoints; the
  same list is in the README and in /.well-known/x402 (field `official`).
- /start has an "On your phone" path: add the connector from a phone's
  browser, use it in the Claude app, and check it with one free first prompt.
- The FAQ answers "Is it free?", "Do I need crypto?", "Does it work on my
  phone?" and "Is my data safe?".
- New page /recipes: prompts to copy into an AI app, each with the tool it
  runs and its catalog price.
- The FAQ's data answer matches /privacy: a tool's input goes to the outside
  source the lookup needs, and a model-backed tool's input goes to its model
  provider.
- /start and /recipes offer card payment only while a card offer is on sale;
  with the credits connector off, /recipes says paid recipes run from a
  computer with a wallet.
- /start notes that on Team and Enterprise plans an Owner adds the
  connector.
- /terms asks that a generated clip of a real person have that person's
  consent and be disclosed as AI-generated, and that a buyer ask the same of
  its own users.
Index:
- The index crawler sends one seller route at most one unpaid price request a
  week, with one more only after an error or a changed stated price;
  registering again still reads at once, and /crawler says the same.
- A large document read from a seller or a registry is parsed in a separate
  process with its own memory limit; one that ends that parser or is too large
  is not parsed, and the previous listing is kept unchanged.
Tools:
- /v1/videos/generations has a higher list price, shown on /api/pricing and
  in its 402.
- ip-info is named "IP address type and reverse DNS"; its route and answer
  are unchanged, and /api/find answers a reverse DNS or PTR lookup search
  with it.
- An image prompt the provider's content filter stops answers 422 with reason
  `content_filtered`, in place of the earlier 400 or 502; a provider outage
  keeps its 5xx answer.
- Tool pages for the tools with the longest descriptions show a shorter
  summary, while their listings and API descriptions are unchanged.
- Crypto-history, coin-ohlc and coin-market-chart-range answer look-back
  statistics computed from a coin's history and no longer return the price
  series or candles.
- coin-history answers what changed since a date in place of the dated price
  snapshot.
- token-price-history answers the same look-back statistics for a token and
  no longer returns price points.
- EDGAR tools, reports and pages share one pace of at most 8 requests a second
  to the SEC's hosts; a call whose read cannot get its turn in time answers
  503 with Retry-After and is not charged on x402.
- New: `POST /api/image-animate` turns a still picture and a motion prompt
  into one silent 4-second 720p clip that opens on the picture, model-backed
  and priced flat per clip.
- Video generation answers 422 with reason `content_filtered` when the
  provider's filter refuses the request at submit, not only when a job
  fails.
- New: `name-records` returns the statements Wikidata records for a name, the
  US trademark serial numbers it records and the Commons file page's author,
  license and restriction tags, each with its source link; the answer makes no
  determination of ownership or permitted use.
- Cert-transparency waits up to 18 seconds for its certificate log across all
  of a call's reads, so a slow but healthy log is served.
- A ticker pack whose payment is settled before its work no longer fails
  because one of its report legs met this server's own pace of EDGAR reads.
- A skill pack with no successful step names each failed step in the
  answer's `pack` and `failedSteps` fields.
- Image-to-video and text-to-video calls end inside the payment's own time,
  the picture's download included; a clip cut off by that time is kept for
  the same request to collect.
- Image-to-video refuses a picture whose pixel data cannot be read before
  anything is sent to the provider.
- name-records and wikidata-entity make one Wikimedia read per host at a
  time across all callers, taking fair turns so one caller's burst never
  refuses another's read.
API:
- /api/find, /api/route and route-and-execute read a task that asks for IP
  geolocation as a miss (`capabilityGap` names it) unless a listed tool is
  named for it; route-and-execute answers 404 for it without running or
  charging anything.
- /api/find and /api/route no longer read the query word "add" inside
  "address", so "add two numbers" is answered with the calculator.
- /api/find, /api/route and route-and-execute read a task that asks only for a
  coin's price on a past date as a miss (`capabilityGap` names it) unless a
  listed tool is named for it.
- route-and-execute answers 400 naming the missing fields when a call to a
  chat completion lacks the fields the seller requires and no other
  candidate can take it, before any purchase.
- route-and-execute no longer asks a chat-room message route for `model` and
  `messages`.
- /api/find and /api/route answer "current bitcoin price" (and btc, ethereum,
  eth) with crypto-price and a coin's volatility with crypto-history.
- /api/find and /api/route read arithmetic written in words ("5 plus 7",
  "seven minus five", "6 times 7") as the calculator's task.
- /api/find, /api/route and route-and-execute read a task that asks only for a
  stock's price history as a miss (`capabilityGap: "stock-price-history"`)
  while no stock history tool is listed; route-and-execute answers 404 without
  running or charging anything.
- On the hosted connector, a paid tool asked without payment and a free tool
  past its limit say what to do next, and every limit says when it resets.
- /llms.txt names the image routes whose payment can settle before their work; a video
  route never is.
- A self-hosted FREE_MODE server's free-limit message names only the limit
  and when it resets.
Operations:
- The operator view of /api/gateway-status shows a projected-runway word for
  each spending and fee wallet a low-balance alarm already reads
  (`FUNDING_RUNWAY_DAYS`), and can watch other wallets by public address
  (`FUNDING_WATCH_ADDRESSES`); it moves no money and refuses nothing.
- /api/gateway-status carries a `crawlParse` word for the crawl's document
  parser; a registry whose whole list could not be parsed reads
  `registry-kept` and pages one issue.
- A seller whose document keeps ending the parser stops having its previous
  listing kept after three such reads or six hours, and its entry reads as
  the seller's failed read.
- Reads of SEC filings share one pace across the server's processes, so a
  deploy's overlap stays under the SEC's rate.
- A crawl cycle in which no seller's documents changed no longer rebuilds the
  route index or the directory.
- The router's seller index frees each replaced listing after a crawl in which
  nothing changed and finds a listing again once a read error clears.
Packages:
- Agent402-mcp 0.17.2 is published for the MCP Registry under
  tools.agent402/agent402, a name verified against the agent402.tools domain;
  the earlier name stays resolvable.

### 2026-11-28 (Tool page payment sentence)
Site:
- On a server that does not set `GATEWAY_SETTLE_FIRST=off`, a tool page
  shows the sentence about calls paid before they run only on the routes
  that can be paid first.

### 2026-11-28 (Funding screener reads every page)
Tools:
- Funding-screener reads the derivatives list page by page down to the call's
  open-interest floor; a read that stops early says so in `scan`, `complete`
  and `truncated`.

## v2.17.1 - 2026-11-27

### 2026-11-27 (Stellar refund proof)
Payments:
- A refund owed on a Stellar payment is proven by the transaction the debt
  recorded, and a buyer who paid again after the failed call is no longer held
  for review.

### 2026-11-27 (ASN lookups, video filter answers)
Tools:
- Asn-info is named IP to ASN lookup and no longer answers geolocation
  searches: its country is the one the regional registry records for the
  address block, which the fraud-signals pack reads as `registryCountry`.
- Asn-info asks a public resolver too when this server's own resolver has not
  answered within one second, and `ownerLookup` names the query when the owner
  name cannot be read.
- /v1/videos/generations answers 422 with reason `content_filtered` when the
  provider says its content filter may have stopped the clip; a provider
  outage still answers 502.
API:
- A Stripe webhook whose signature does not verify is answered a fixed
  message.
Site:
- /privacy is dated 2026-11-27: an asn-info lookup also goes to a public
  resolver when this server's own resolver has not answered within one
  second.

## v2.17.0 - 2026-11-26

### 2026-11-26 (summaries, receipt checks, token brief)
Tools:
- summarize returns a short summary of a web page (`url`) or of text you send
  (`text`). The summary is AI-generated: a third-party model writes it, and
  the answer carries `aiGenerated: true`.
- Receipt-verify checks a signed receipt against the keys this server
  publishes and, when you send them, against the answer and the request it
  names, free through proof of work.
- token-brief writes a token's own name and symbol into its Markdown as inert
  text, so no heading, link or table syntax in a name renders.

### 2026-11-26 (bring your own key)
API:
- On a server that sets `UPSTREAM_KEY=on`, github-repo takes your own GitHub
  token in the `X-Agent402-Upstream-Key` header with an x402 payment and
  sells the call at the own-key price, the catalog's lowest flat price. The
  key is sent only to GitHub, used for that one call and never stored. A key GitHub refuses answers 401 or 403 with
  `charged: false`, a key that arrives over plain HTTP answers 400 and is not
  used, and after 5 refused keys in 15 minutes the header answers 429 with
  Retry-After while the same call without it stays on sale.
Site:
- On a server that sets `UPSTREAM_KEY=on`, /terms and /privacy each carry an
  item about a key you send for another service, dated 2026-11-26.

### 2026-11-26 (site search endpoint)
API:
- `/.well-known/search` answers the same search as /api/find, by GET with
  `?q=` or QUERY with the task in the body, and every page names it in
  `agent:search` meta tags.
- A search for `readclean` finds extract, and one for cleaning junk out of
  text or logs finds the text hygiene pack.
- POST /api/receipts/verify answers 400 naming `request.body` when the request
  sent with a receipt nests more than 64 levels deep.

### 2026-11-26 (seller index price check)
Index:
- The unpaid price check skips a route the seller's own documents mark free,
  sends a POST only to a route they mark paid, and waits days before asking
  again a route that answered without a 402.
Router:
- The router lists some outside sellers without buying from them: such a
  seller reads `listed_only` on its index row and a buyer can pay it directly.

### 2026-11-26 (page counter)
Site:
- The page counter's loader records no session and shows no survey unless its
  configuration says exactly otherwise, and reads only on/off switches from
  the page.

### 2026-11-26 (mcp protocol versions)
MCP:
- The hosted connector at /mcp answers clients that name an earlier protocol
  version (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, or the SDK's
  2024-10-07) in the request body as well as the header.

### 2026-11-26 (stock history)
Tools:
- On a server that sets `STOCK_DATA_PROVIDER=databento`, under that
  operator's own Databento data license, stock-history returns daily bars
  from the DBEQ venues (IEX, NYSE Texas (formerly NYSE Chicago), NYSE
  National), at least 24 hours old: each answer says `consolidated: false`,
  names the venues and gives `latestAvailable`. Not consolidated market
  data; information only, not investment advice.

### 2026-11-26 (model retirements)
Models:
- Calls naming `gpt-5` or `o3` are served by `gpt-6.1-sol`, `gpt-5-mini` by
  `gpt-6.1-terra` and `gpt-5-nano` by `gpt-6-luna`, the successors OpenAI
  names, from their 2026-12-11 retirement, and `gpt-5-pro` and `o3-pro` by
  `gpt-6.1-sol-pro`, the pro mode of OpenAI's named successor;
  `anthropic/claude-opus-4.5` moves to `anthropic/claude-opus-5.5` from
  2027-01-22.

### 2026-11-26 (holidays and money stock)
Tools:
- public-holidays gives local and English holiday names through 2027-01-31
  and English names only after; us-macro-series reads M1 and M2 from the
  Federal Reserve's H.6 release file, with the same values.

### 2026-11-26 (privacy)
Site:
- /privacy is dated 2026-11-26: a refused paid attempt is recorded (route,
  network, reason, amount quoted, time, and the payer only when the payment
  verified) and kept 90 days; a signed export or erase request for a wallet
  includes those records; and a search on /.well-known/search that finds no
  tool is kept as text, as one on /api/find is.

### 2026-11-25 (rate limits)
API:
- Every 429 this service answers carries Retry-After, in whole seconds.

### 2026-11-25 (region block: unreadable locations)
Payments:
- A paid request whose location header arrives repeated with different
  values or malformed is answered 451 with reason `location_unreadable`
  (SANCTIONS_GEO_BLOCK, on by default) before any payment is verified
  (`charged: false`); an unpaid request is served as before.

## v2.16.0 - 2026-11-25

### 2026-11-25 (region block)
Payments:
- A request from a region under comprehensive U.S. sanctions, or from a
  country this service does not serve, is answered 451 with reason
  `unavailable_in_region` before any payment is verified or settled
  (SANCTIONS_GEO_BLOCK, on by default). An x402 payment's answer says nothing
  was charged (`charged: false`); a Tempo push credential's answer says the
  transfer it names was not claimed (`transferClaimed: false`). /health and
  the legal pages answer from anywhere.

### 2026-11-25 (terms, AI marks, Solana fields, refund lookup)
Site:
- /terms and /privacy are dated 2026-11-25. A change to the terms applies to
  calls and purchases made on or after the date it is posted with, never to a
  dispute that arose before it, and an active subscription keeps the price it
  was bought at. If the hosted service stops, an unspent prepaid balance is
  refunded to the card that bought it and any amount owed is repaid under the
  refund terms.
Tools:
- A generated image or MP3 file carries the AI-generated mark inside the file
  (XMP in PNG, JPEG and WebP, an ID3 tag on an MP3 that has none); a file that
  already carries content credentials or its own XMP is passed through
  unchanged.
- The Solana token tools and the token brief no longer return the token
  index's own verified flag or organic score (token.isVerified, organicScore,
  organicScoreLabel) or a report's verification block.
Payments:
- The refund lookup answers `held` for a refund that is recorded and held for
  review and has not been paid, where it answered none before.

### 2026-11-24 (computed market screens)
Tools:
- The market screens built on CoinGecko data answer only what they compute and
  state each formula in a `method` field; the source's own prices, volumes,
  market caps, liquidity, funding rates, basis, open interest and percent
  changes are no longer returned, on the /ref and /aws copies too.
- exchange-spread no longer returns medianPriceUsd, volumeWeightedPriceUsd or
  each venue's bidAskPct; it returns volumeWeightedVsMedianBps and, per venue,
  pricePercentile and quoteWidthVsMedian.
- funding-screener no longer returns each venue's fundingPct and basisPct, the
  funding and basis minPct and maxPct, or openInterest.totalUsd; it returns
  each venue's annualizedPct rounded to 0.01, percentile, basisVsMedianPct and
  flags (extreme-positive-funding, extreme-negative-funding, far-from-median),
  annualizedMedianPct, basis.rangePct and openInterest.tier in each answer.
- dex-pool-health no longer returns liquidityUsd, volume24hUsd,
  lockedLiquidityPct, activity24h.trades or the recent trades' medianUsd,
  p90Usd and largestUsd; it returns a 0-100 healthScore from five stated
  components, liquidityTier, activity24h.tier and
  buySellRatio, and p90ToMedian and largestToMedian.
- defi-screener no longer returns each token's change24hPct, change7dPct and
  athDrawdownPct or categoryTotals.marketCapUsd; it returns
  change24hPercentile, change7dVsCategoryPct, change7dPercentile,
  athDrawdownBand and capWeightedChange7dPct. chain-board no longer returns
  change24hPct, athDrawdownPct or market.change24hPct; capRank is its own
  place among the 250 largest coins, and it returns change24hPercentile,
  athDrawdownBand and market.outpacingMarketSharePct. dex-volume-board no
  longer returns totals.volume24hUsd or totals.liquidityUsd in its answer.
- stablecoin-peg no longer returns each coin's price, high24h, low24h and
  marketCap; it returns capRank and marketCapSharePct. token-diligence no
  longer returns each row's market block, supply counts or rank, or the market
  caps in its byMarketCap ranking (the order stays).

### 2026-11-24 (source terms, neutral names, MCP flagships, package names)
Tools:
- fred-series (us-macro-series) and fred-release-observations
  (us-macro-series) are retired and answer 410 naming that replacement, which
  takes the same inputs and gives the same answer; the macro-snapshot skill pack replaces
  fred-snapshot, whose route answers 410 naming it. The tools serving New York Fed rates are not offered for resale
  through a third party, and say why.
- Market-calendar compiles its calendars from public sources, and every answer
  names them, carries their credits and says the facts are not exchange data;
  the HKEX day has its 12:00 to 13:00 break.
- settlement-calendar cites each rail's rule to public sources and carries
  their credits; CHAPS answers no longer state operating hours.
- Token-safety, token-risk and token-risk-pro compute every token fact here
  from chain reads, a simulated trade that sends nothing and the Sourcify ABI;
  a fact not computed is null with its reason in limits, Celo joins the report
  chains, and an unsupported chain answers 422 naming the supported ones.
- Token-safety no longer returns a verdict: its verdict, because, blocking and
  warnings fields are removed, and each answer lists the named facts found
  (flags), what could not be checked (unknown), its sources and limits, and a
  notice that these are facts and not investment advice. token-risk,
  token-risk-pro, the Solana token tools and the token brief follow the same
  rule and never pass through a source's score, risk levels or verdict words.
- fx-rate, fx-historical, fx-timeseries and fx-dashboard say before payment
  and in every answer that the ECB reference rates are available free of
  charge at ecb.europa.eu, and each answer says whether its rate is the ECB's
  own or computed from it (`rateBasis`).
- Search-suggest keeps each prefix's suggestions for a day, and every answer
  carries the license link and says it is not affiliated with the Wikimedia
  Foundation.
- tts, tts-lite, tts-hd, v1-audio-speech and dub say before payment and in
  every answer that the voice is AI-generated (`aiGeneratedVoice`, or the
  X-AI-Generated header on audio bytes).
- earthquakes, the openFDA tools and geo-lookup answers carry the credit line
  their sources ask for.
- rwa-markets says why a reference rate is missing (referenceStatus read,
  rate_table_unreadable or rate_not_listed) and never reports a missing rate
  as 0.
- image-ocr runs on tesseract.js 7 and reads its lines from the recognized
  page tree.
- The professional article report takes a neutral name, and the reports on an
  issuer carry a line that they are not investment advice.
Gateway:
- Speech and transcription answers name agent402 in their provider field;
  the model field still names the model that ran.
- The pro and premium chat tiers list their server tools as
  agent402:web_search, agent402:web_fetch and agent402:datetime on /v1/models;
  the earlier type names are still accepted on input.
- /v1/models names the web search engine of agent402:web_search and of the
  grounded tier as agent402-web; a request may name engine "agent402-web",
  and any other engine is refused as before.
Payments:
- A refusal says nothing was charged only on a call answered to its own
  caller; a step inside a charged answer does not print it, and a delivered
  answer never carries it.
- The Algorand seller catalog builds in the background at boot and refreshes
  on its own schedule; a route-execute call that meets a cold catalog waits
  only within its payment window, then answers an uncharged 503 with
  Retry-After.
- A server that sets INK_RELAYER_KEY settles an Ink payment through its own
  relayer after the listed settlement providers, only after a refusal that
  moved nothing.
- Tempo payments from a configurable account envelope are read and screened
  like any other, a subscription key authorization carrying a high-s signature
  is refused, and Stellar payments are read with stellar-sdk 17 and
  @x402/stellar 2.32.
- Rate limits read every spelling of one address (IPv6 case, leading zeros, an
  IPv4-mapped form) as one key.
- Chain reads default only to endpoints whose terms permit commercial use; a
  chain with no such public endpoint reads the keyed lane when one is set.
MCP:
- The hosted connector and agent402-mcp list pdf.markdown, macro.series and
  weather.current as flagship tools in place of web.search, web.news and
  web.answer; the earlier names still run their catalog tools and are not
  listed.
- The hosted connector lists every tool under a plain name (catalog_search for
  catalog.search) at /mcp?tool_names=underscore, for hosts that refuse a dot
  in a tool name; either spelling runs.
Site:
- /llms.txt, /agents.md and server.describe open with SEC filings as the first
  call (edgar-filings, then edgar-company-facts), and the integration pages
  use the SEC tools in their examples.
- /terms adds a section on third-party names and marks, linked from every
  page's footer, and pages that name another owner's mark print that owner's
  notice. /terms also asks a buyer who offers synthetic speech to its own
  users to pass the AI-generated disclosure on.
- Chains are named in plain text, and published prose names no settlement
  counterparty.
- A /docs slug typed in another case 301s to its canonical path, a retired
  route's 410 suggests its declared replacement first, then tools in its
  category, /aws/start states the sanctions eligibility /terms sets and lists
  settlement-calendar with the calendars, and /crawler lists the
  search-suggest User-Agent.
- The server images install dependencies in a builder stage and ship no
  compiler; the server moves to undici 8, better-sqlite3 13, jsdom 31,
  TypeScript 7 and mppx 0.21.
Operations:
- The scheduled checks page when the holiday source's commercial terms lapse,
  and the paid canary reads its Monad funding on the keyed lane without
  printing the key.
Packages:
- The framework packages take neutral names, same API: agent402-function-calling
  0.3.0 (was agent402-openai-tools), agent402-messages-tools 0.3.0
  (agent402-anthropic-tools), agent402-stream-tools 0.3.0 (agent402-ai-sdk),
  agent402-structured-tools 0.3.0 on npm and 0.2.0 on PyPI (agent402-langchain),
  agent402-function-tools 0.3.0 (agent402-llamaindex), agent402-dev-kit-tools
  0.2.0 (agent402-google-adk), agent402-agent-loop-tools 0.3.0
  (agent402-strands), agent402-action-provider 0.3.0 (agent402-agentkit),
  agent402-runner-tools 0.2.0 (agent402-openai-agents), agent402-actions-plugin
  0.4.0 (elizaos-plugin-agent402) and agent402-model-provider 0.7.0
  (agent402-openclaw, CLI `agent402-model-provider`). Each earlier name's last
  release depends on its new name, re-exports it and prints a one-time notice.
- agent402-mcp 0.17.1 lists the new flagship tools. Package license files and
  author fields name Cardhavok LLC (doing business as Havok Holdings LLC);
  agent402-mcp 0.17.1, agent402-client 0.12.2 and agent402-tollbooth 0.13.1
  carry them. The tollbooth README cites Coinbase's own documentation for its
  Coinbase Business section.
- Agent402-tollbooth 0.13.2 gives every Tempo challenge a random `opaque`
  value bound into its id, so paying one challenge never refuses another
  minted in the same millisecond.

## v2.15.0 - 2026-11-24

### 2026-11-24 (chain reads, source credits, caller URLs, receipts by token)
Tools:
- Evm-rpc, eth-call, chain-storage and event-logs read Base, and other chains
  answer 400, as the x402 toolkit's chain reads do on Monad; wallet-balances
  reads this server's own RPC lanes, onchain-sql-schema is served from the
  schema kept here, and the signature lookups read Sourcify's signature
  database.
- Whois answers registration facts computed from the registry record,
  domain-availability returns no record fields and holds a daily cap per
  registry, archive-snapshot answers a computed Wayback Machine link without
  asking the archive, cert-transparency makes its second search only with its
  key, and search-suggest reads Wikipedia's opensearch.
- Answers carry their source's credit where the source asks for one (crt.sh,
  Team Cymru, Hyperliquid, RugCheck, EAS and Wikipedia), and contract
  source answers carry each file's license; the catalog text and the 402
  samples are unchanged.
- A tool that reads a URL the caller names sends the Agent402-Fetch token in
  its User-Agent and honors robots.txt for that token.
Payments:
- The report products settle first under the same plan as the /v1 routes, and
  a streamed answer's signed receipt is kept and fetched at
  /api/receipt/<token>, by the random token its response head names, never by
  its settlement.
- An x402 payment that a settlement provider's compliance check, or this
  server's own sanctions screening, refuses is final: it is not sent to
  another settlement provider, it is not charged, and its 402 says so (reason
  settlement-compliance-refused).
Site:
- /terms adds a model outputs section and a clause on caller-named URLs, and
  /crawler describes those reads. The lead sentence scopes signed receipts to
  successful direct calls. /start shows the wallet new command for a first
  wallet.
MCP:
- The connector sign-in answers every token it cannot accept with 401
  invalid_token.

### 2026-11-24 (open data credits, resale clearance, status, pages)
Tools:
- Sahm-rule, cpi-yoy, unemployment-rate and fed-funds read the Bureau of Labor
  Statistics and the Federal Reserve Bank of New York directly, and each
  answer's `credit` names its publisher.
- World-bank-indicator serves only CC BY 4.0 and CC0 indicators, with the
  World Bank's credit and license in the answer, and answers 422 for any
  other; world-bank-search, barcode-lookup (Open Food Facts) and country-info
  (ODbL, /data/countries.json) answers carry their source's credit and
  license.
- fema-disasters names OpenFEMA as its source.
- A metered route's quote counts each piece of the input as at least one token
  per eight characters.
Payments:
- A tool is sold through a referral link only when its sources are cleared for
  resale through a third party, or it reaches none; a referral payment from a
  blocked wallet is refused, as is every one while the screening list cannot
  be read.
- A card dispute closed for review keeps its key frozen until it is resolved,
  and /terms states where a fraud-warning refund goes.
Site:
- /status reads a rail left out of the latest canary as unknown, with its age,
  and the settlement gas word clears only past the floor plus a margin.
- While the server sheds load, the x402 manifest, /openapi.json, /llms.txt,
  /llms-full.txt and /api/pricing answer their last good copy.
- Robots.txt lets the named AI agents fetch the proof-of-work challenge,
  public report pages are served with the report drawn, the home page heading
  names x402 and MPP, the playground loads a picked tool's form on demand,
  insider pages show per-insider totals, a page with too little to show is not
  indexed, and the credits and sign-in pages share the site shell.
Packages:
- Agent402-tollbooth 0.13.0, a minor release, answers `--help` and
  `--version`, ships its `deploy/` files, and charges a request with an empty
  User-Agent, except a GET or HEAD of a health path (`healthPaths`, default
  `/healthz` and `/health`; `TOLLBOOTH_HEALTH_PATHS` for the CLI).
- agent402-mcp 0.17.0: `wallet new --help` prints the usage and makes no key.
- The meta-tool adapters pass the server's error body through to the caller.
- The other adapters (elizaos-plugin-agent402 0.3.2 among them) and agent402-openclaw
  add the server's error text to a failed catalog or discovery read.

### 2026-11-24 (agent402-mcp 0.17.0)
Packages:
- Agent402-mcp 0.17.0: `npx agent402-mcp wallet new` makes a fresh wallet key
  on this computer, stores it where `npx agent402-mcp setup` would, and prints
  the wallet's address; the key is never printed, and a key already stored is
  never replaced.
- agent402-client 0.12.1, agent402-tollbooth 0.13.0 and agent402-openclaw
  0.6.2 publish their READMEs with the lead sentence that scopes signed
  receipts to successful direct calls.
- Agent402-mcp 0.17.0: no daily budget is written or applied by default;
  `setup` and `wallet new` print how to set `AGENT402_MAX_USD_PER_DAY`, and
  the $5 per-call cap is unchanged.
- agent402-langchain 0.2.13, agent402-ai-sdk 0.2.14, agent402-openai-agents
  0.1.14 and agent402-google-adk 0.1.14 refuse a paid call listed above $5 by
  default (`maxPerCallUsd`; `0` or `off` turns it off), take an opt-in
  `dailyLimitUsd`, and refuse a proof-of-work challenge above 28 bits;
  the Python adapter does the same from its next PyPI release, through
  `max_per_call_usd` and `daily_limit_usd`, its own option names.
- agent402-openclaw 0.6.2, agent402-agentkit 0.2.1, agent402-anthropic-tools,
  agent402-openai-tools, agent402-llamaindex and agent402-strands 0.2.2 ship
  TypeScript declarations, as do the four adapters above.
- Agent402-tollbooth 0.13.0 charges Claude-SearchBot, MistralAI-User,
  GoogleOther and other current AI crawlers by default, and refuses to start
  in one line when its facilitator does not settle the configured network.
Site:
- Every install line on the site and in the docs pins agent402-mcp 0.17.0.

### 2026-11-24 (thirty retired tools)
Tools:
- onchain-sql-week, onchain-sql-range and fred-release-observations are
  retired and answer 410 naming onchain-sql, onchain-sql and us-macro-series.
  A partial onchain-sql walk no longer lists longer routes.
- solana-rpc, x-post-counts, x-trends, fc-cast-search, fc-cast-metrics,
  fc-channel-feed, fc-trending, fc-user-casts, fc-cast, fc-cast-replies,
  fc-channel, fc-user-search, farcaster-profile, farcaster-by-address,
  options-summary, crypto-options-chain, options-ticker, sol-swap-quote,
  sol-token-lookup, judge-vision, judge-locate, judge-long, fred-search,
  fred-series-info, fred-release-calendar, crypto-news and gravatar-check are
  retired and answer 410 and name none. The three judge previews answered at
  POST /v1/judge/vision, /v1/judge/locate and /v1/judge/long, and the 410 for
  the last points to /v1/judge; options-chain names none now that its pointer
  is retired.
- Sol-price reads each mint's price, 24-hour change and liquidity from the
  deepest DEX pair that trades it; its route and answer fields stay, and a new
  `priceFrom` field says whether the mint was the pair's base or quote token.
Skill packs:
- macro-economics, macro-dashboard and macro-context read the same series
  without the release calendar step, and their prices follow.
Site:
- /markets lists perpetuals, market signals and DeFi, without an options
  group.

### 2026-11-24 (fred-series from its publishers; code execution retired)
Tools:
- code-run and code-run-pro are retired and answer 410 and name none: code
  execution is no longer offered.
- fred-series now reads each series from the agency that publishes it and
  serves a published list of FRED series IDs (90) instead of any FRED ID:
  labor and price series (UNRATE, UNRATENSA, U6RATE, CIVPART, EMRATIO,
  UNEMPLOY, CLF16OV, CE16OV, PAYEMS, USPRIV, MANEMP, CES0500000003, AHETPI,
  AWHAETP, AWHNONAG, JTSJOL, JTSJOR, JTSHIR, JTSQUR, CPIAUCSL, CPIAUCNS,
  CPILFESL, CPIUFDSL, CPIENGSL, CUSR0000SAH1, PPIACO, PPIFIS) from the Bureau
  of Labor Statistics; GDP and GDPC1, and monthly personal income and outlays
  (PCEPI, PCEPILFE, PCE, PCEC96, PI, DSPI, PSAVERT) from the Bureau of
  Economic Analysis; the Treasury constant maturities (DGS1MO through DGS30),
  the T10Y2Y and T10Y3M spreads, the real yields DFII5 through DFII30 and the
  T5YIE and T10YIE breakeven rates from the Treasury's daily par yield curves;
  M1SL, M2SL, M1NS and M2NS (H.6), the exchange rates DEXUSEU, DEXUSUK,
  DEXUSAL, DEXJPUS, DEXCHUS, DEXCAUS, DEXMXUS, DEXSZUS, DEXKOUS, DEXINUS,
  DEXBZUS and the dollar indexes DTWEXBGS, DTWEXAFEGS, DTWEXEMEGS (H.10), and
  MPRIME, TB3MS, TB6MS, TB1YR and GS1 through GS30 monthly (H.15) from the
  Federal Reserve Board; DFF, EFFR, FEDFUNDS, SOFR and OBFR from the Federal
  Reserve Bank of New York; and GFDEBTN from Treasury Fiscal Data. Each answer
  carries its publisher's credit and terms link. Other IDs, including licensed
  series such as SP500 and Freddie Mac's mortgage rates, answer 404 with the
  supported list. What changed for a caller: FRED's frequency codes other than
  d, w (or wef), m, q, sa and a now answer 400; with no startDate a BLS series
  answers its last 10 years and a daily Treasury or H.10 series its last 2
  calendar years; a Treasury window may touch at most 10 calendar years and an
  H.10 window starts at most 10 years back; and a publisher file this server
  does not hold yet can answer 503 with Retry-After. The route, the other
  inputs, the answer shape and the price are unchanged; units, frequency, the
  spreads and the breakeven rates are computed here and marked derived.

## v2.14.0 - 2026-11-23

### 2026-11-23 (redact, then chat)
Tools:
- POST /api/redact-chat masks email addresses, card-like digit runs, US SSNs
  written 123-45-6789, US-style phone numbers and IPv4 addresses on this
  server, then sends only the masked text to a chat model in one paid call. It
  is model-backed; the masking is pattern-based and other forms pass unmasked,
  so review the text for anything else sensitive.

### 2026-11-23 (start here page)
Site:
- A new /start page gives the one step that adds Agent402 to Claude desktop,
  Claude Code or Cursor, lists what runs with no wallet, and shows how to pay
  from a wallet holding USDC on Base.
Docs:
- The /start and /base pages, payment.info, /llms.txt, the README and the wiki
  say that an x402 exact payment on Base is a signature, so the paying wallet
  needs only USDC, no ETH.

### 2026-11-23 (agent402-mcp 0.16.0 and agent402-client 0.12.0)
Packages:
- Agent402-mcp 0.16.0: `npx agent402-mcp setup` asks for the wallet key once
  and keeps it in the OS keychain (where none is available, in a file only
  your user can read).
- agent402-mcp 0.16.0 reads a key with or without its `0x` prefix, adds
  optional daily and monthly spending caps kept across restarts, and saves
  media answers as files, with small images also kept inline.
- agent402-client 0.12.0: `normalizeEvmKey` reads a private key with or
  without its `0x` prefix, and names the setting in its error, never the
  value.
Site:
- Every install line on the site and in the docs pins agent402-mcp 0.16.0.

### 2026-11-23 (prepaid credits purchases and controls)
Credits:
- On a server with `CREDITS_SALES=on` and its private credits table set,
  smaller credit packs are on sale, and a pack above the daily purchase limit
  is not offered.
- On a server with `CREDITS_SALES=on` and its private credits table set, a
  credits purchase is made signed in to the balance page at /credits/account,
  and `POST /api/credits/checkout` answers 401 with the sign-in address.
- On a server with `CREDITS_SALES=on` and its private credits table set, the
  balance page at /credits/account sets a daily and a per-call spending limit
  on each key and revokes a key.

### 2026-11-23 (credits keys protected)
Credits:
- A credits key is frozen while a dispute of the payment that loaded it is
  open, and while a fraud warning on that payment is reviewed; its unspent
  balance goes back to that payment's card.
- When a dispute of one payment on a topped-up key is decided against us, only
  that payment's share comes off the balance.
- `POST /api/credits/revoke` with a key in the Authorization header disables
  that key at once, with the same answer for every key.
- A request whose address carries a credits key or a connector token is
  refused with a 400 before it is read, and the answer never repeats it.

### 2026-11-23 (connect an app to your credits)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, an app added at /mcp/credits signs you in with an emailed code
  and pays for paid tool calls from your credits balance under a daily cap you
  set.
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, a first purchase starts from the same sign-in at /mcp/credits,
  and /start and payment.info name that address.
Credits:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, the balance page lists each app connected at /mcp/credits with
  its spend today, changes its daily cap and disconnects it.

### 2026-11-23 (another Tempo dollar token)
Payments:
- On a server that offers Tempo and sets `TEMPO_CURRENCY=usdc,ousd` (or lists
  `ousd` among its Tempo tokens), the Tempo rail also takes OUSD as its own
  challenge, and a refund of an OUSD payment goes back in OUSD.

### 2026-11-23 (signed agent requests labeled)
Payments:
- On a server that sets `WEB_BOT_AUTH=on`, a request signed by Visa CLI under
  the Trusted Agent Protocol is labeled as that agent in the traffic rollup;
  prices, limits and payment are unchanged.

## v2.13.0 - 2026-11-22

### 2026-11-22 (speech model headers)
Gateway:
- Every speech answer, an idempotent replay included, names the model that
  produced it in the `X-Agent402-Model` header, with
  `X-Agent402-Model-Fallback: 1` when a model other than the one named served
  it.

### 2026-11-22 (named speech model length)
Gateway:
- On a server that lists it in `NAMED_AUDIO_MODELS`,
  `elevenlabs/eleven-v3-conversational` takes up to 1,000 characters on
  `/v1/audio/speech`, listed on its `/v1/models` entry.

### 2026-11-22 (chain names on the router and index)
Router:
- `/api/route?network=` and `/api/index/tools?network=` accept the short name
  of every chain we list (celo, monad, avalanche, sei, optimism, stellar,
  algorand and the rest).

### 2026-11-22 (MCP connector JSON answers)
MCP:
- The hosted MCP connector answers JSON to clients that accept JSON without
  naming an event stream, and the `memory.read` MCP listing now carries
  example arguments.

### 2026-11-22 (parse tools)
Tools:
- Five new tools, free through proof of work: number-words, encoding-detect,
  log-timestamps, csv-aggregate and json-lint.
- time-convert takes a `zones` list and returns one instant in up to 50 time
  zones in one answer.
- csv-to-json takes delimiter names (semicolon, tab, pipe) or any single
  character other than a quote or a line break.
- json-lint lists a duplicate key up to 200 characters and its path up to
  300 (`keyTruncated`, `keyLength` and `pathTruncated` say when one was cut).
- csv-to-json and csv-aggregate answer 413 before building an answer that
  would pass 5 MB (a long column name repeated per row or per group).

### 2026-11-22 (domain availability)
Tools:
- New domain-availability tool asks the TLD's own registry over RDAP whether a
  domain name is registered; a name under a registration reads registered null
  with the registration in `registeredParent`, registry notices pass through
  as links in `registryNotices`, and lookups to each registry are paced.

### 2026-11-22 (onchain-sql day reads)
Tools:
- onchain-sql: a long-range plain row select on `solana.instructions` that
  runs past the query service's time window is now read one day at a time,
  with partial answers marked in fields.
- onchain-sql: a call read one day at a time sends at most 3 queries in
  all, the whole-range send included; a range with more days answers the
  first ones, and its fields name the limit and where to continue.
- onchain-sql: only a query whose ORDER BY starts with block_time (quoted or
  not) is read one day at a time; any other first key is answered as before.
- A walk that read at least one day is a served answer and is charged at
  this route's price, even when it is partial or holds no rows; a walk that
  read no day answers 422 and is not charged (a Tempo push payment is final
  before the call and is booked as owed). A caller who leaves mid-walk gets no
  further day sent.

### 2026-11-22 (seller-trust wallets)
Router:
- Seller-trust's `routerGate` names the wallet its settled calls were measured
  at (`measuredAtWallet`), the Base payTo the seller's 402 named at our last
  crawl (`crawledPayTo`) with that wallet's own counted calls, and a
  `walletNote` when the two differ.

### 2026-11-22 (regex time limit)
Tools:
- The regex tool's 750 ms limit covers only the pattern's own run; a
  catastrophic pattern is still stopped and not charged.

### 2026-11-22 (directory network filter)
Index:
- The tool directory's network filter (`/api/index/tools?network=`) now
  matches a chain ID exactly, so eip155:10 no longer also returns eip155:100
  listings.

### 2026-11-22 (identifier checks, build logs, JSON repair, Solana RPC)
Tools:
- New tools: id-validate checks the format, and the check digits where the
  type has them, of BIC, NINO, CPF, CNPJ, ABN, SEDOL, ISIN, LEI and Norwegian
  organization numbers; build-log-triage finds and classifies the first real
  error in a CI log; json-repair fixes broken JSON and lists its fixes;
  solana-rpc offers read-only Solana mainnet JSON-RPC.
- solana-rpc reads raw account bytes through a dataSlice of at most 64 KB
  (or jsonParsed), takes getTokenAccountsByOwner with a mint filter, and
  serves a large block's signatures as the first 1,000, marked partial.

### 2026-11-22 (onchain-sql range and week)
Tools:
- New: onchain-sql-range reads up to 31 days of a plain row select on
  solana.instructions in one call (x402 exact on EVM chains, as a job), and
  onchain-sql-week up to 7 days on every payment rail, Solana included;
  a partial onchain-sql walk lists the routes that cover its range in
  `longerRange`.

### 2026-11-22 (Solana fee payer status)
Operations:
- `/api/gateway-status` adds `solanaFeePayer` (ok, low, empty, unknown or
  off): a status word for whether the fee payers of the Solana facilitators
  that take quotes can cover settlements; no balances are shown.

## v2.12.1 - 2026-11-22

### 2026-11-22 (agentic commerce)
Site:
- The lead line now reads: Agent402 is the payment and trust layer for
  agentic commerce, and the glossary defines agentic commerce, with Agentic
  Finance (AIFI) as its applied finance layer.

## v2.12.0 - 2026-11-22

### 2026-11-22 (settle-first calls)
Payments:
- On a server that does not set `GATEWAY_SETTLE_FIRST=off`, some calls are
  paid before they run; a failed one can be retried free with the same
  payment, or is refunded. This covers model calls and web search and
  answers, image generation, speech, transcription, judgment and code runs.
- On a server that does not set `GATEWAY_SETTLE_FIRST=off`, a payment whose
  settle-first call failed can be sent again at most twice; a third resend
  runs nothing, is not charged again, and returns its refund status.

### 2026-11-22 (settle deadlines and card captures)
Payments:
- On Base, Polygon, Arbitrum, Optimism, Avalanche, Celo, Monad and Sei, a
  USDC payment whose transfer is already on chain is served as soon as the
  chain shows it, without waiting for the facilitator's answer.
- A settlement that does not confirm within its network's limit (60 seconds;
  20 seconds on Celo) is answered as unconfirmed rather than held, and a
  transfer that lands afterwards is booked as owed and refunded.
- Sending the same payment again for the same call after its transfer lands
  returns the call's answer, and any refund booked for it is canceled.
- A card payment whose capture Stripe answers from an earlier request's
  record is reported as not confirmed and reviewed, never as uncharged.
- Card captures that Stripe has not confirmed are read back automatically
  and closed once Stripe settles them.
Tools:
- When the access-key check, Office, image, HTML or PDF queues are full of
  one caller's work, a call from someone else still gets a place.
- feed-parse and xml-to-json parse in an isolated worker, so a large feed or
  XML document no longer holds other requests.

### 2026-11-22 (price webhook notices, the seller manifest and a retirement)
Tools:
- Price webhooks now announce a watched tool that is retired or no longer
  served, once, with `to: null` and a status, and a working subscription is
  never removed to make room for a new one.
- New: vat-validate checks an EU VAT number's format and check digits
  offline for all 27 member states plus XI (Northern Ireland), free with
  proof of work.
- market (GET /api/market/tick) joins the routes that are retired and answer
  410; market names crypto-price as the replacement.
Surfaces:
- /sell documents the manifest shape the index reads and the same-origin
  rule.
- The index also reads a manifest's items array.
- Tool search finds the right tool for plurals, version numbers, common
  synonyms and question-shaped requests, and splits two-part tasks into a
  plan.
- Every /tools page now carries a sitemap lastmod.
- Chain pages' activity charts and the revenue view now resume from their
  stored scan state after a restart, reading only new blocks.

### 2026-11-22 (wallet subscription renewals retried)
Payments:
- On a server with MPP subscriptions on, a wallet subscription whose renewal
  fails is retried on a schedule through its grace window and canceled only
  if every retry fails.

### 2026-11-22 (Tempo network fees paid by the server)
Payments:
- On a server that sets `TEMPO_GAS_SPONSORSHIP=on`, Tempo buyers can have
  their network fee paid by Agent402 on a challenge that offers it; past a
  limit the challenge is the ordinary one and the buyer pays its own fee.

### 2026-11-22 (a spend floor for a returning wallet's paid day)
Pricing:
- On a server that sets `RETURNING_WALLET_PRICE=on`, a returning-wallet paid
  day counts only when the wallet spent at least the per-day floor
  (`RETURNING_WALLET_MIN_DAY_SPEND_USD`) that UTC day.

## v2.11.0 - 2026-11-21

### 2026-11-21 (a mid router tier, price webhooks and router benchmarks)
Router:
- `route-execute-mid` (`POST /api/route/execute-mid`) is a new execution tier
  between `route-execute-plus` and `route-execute-max`, one flat price for a
  tool priced above the plus tier's cap and at or under its own; /api/pricing
  lists its price, and /api/route names the tier a tool needs in `executeVia`.
- `GET /api/router-benchmarks` gives this server's measurements of outside
  sellers in aggregate (the share of the router's recorded purchases a seller
  answered 200 after payment, and the uptime, responsiveness and price-match
  scores of sellers the router bought from beside those it did not), naming no
  seller and publishing a statistic only when at least five sellers are scored
  on it.
Tools:
- `price-webhook` (`POST /api/price-webhook`) registers an https URL that gets
  a signed POST (`X-Agent402-Signature`, with the same `X-Agent402-Delivery`
  id on a retry) when the list price of a tool it watches changes; a
  subscription lasts 90 days, one wallet holds up to 25, a registration is
  kept only when the call that made it settles, and a 410 from the receiver or
  the free `POST /api/price-webhook/unsubscribe` removes it.
Surfaces:
- A tool priced per request can carry `fromInput` on `/api/pricing`: a small
  valid body that its 402 quotes at or under the list price.
Operations:
- A server with no signing key (`PRICE_WEBHOOK_SIGNING_KEY`, else
  `POW_SECRET`) answers a price webhook registration 503 and stores nothing,
  `PRICE_WEBHOOK_DELIVERIES=off` holds deliveries while registrations and
  removals keep working, and `PRICE_WEBHOOK_LIFETIME_DAYS` and
  `PRICE_WEBHOOK_MAX_PER_PAYER` set how long a subscription lasts and how many
  one wallet holds.
- `SOR_EVM_UNPROVEN_CHAINS` lists EVM chains other than Base on which the
  router tries a seller below the settlement floor, under one per-call ceiling
  (`SOR_EVM_UNPROVEN_MAX_USD`) and the Base tier's per-seller and daily
  windows; unset, that tier stays on Base alone.
- The Bazaar keep-alive pays a route priced per request with its `fromInput`
  body, and never above the list price.
Privacy:
- /privacy and the service manifest's data handling say what a price webhook
  registration keeps (the URL, the tools it watches and a keyed digest of
  the registrant) and for how long.

### 2026-11-21 (checked coin prices, FRED terms and mailbox providers)
Tools:
- `price-coingecko` rows carry `stale` and, in USD, `divergencePct` against
  a second source, and the answer's `check` names that source or says why no
  check ran, as `crypto-price` does.
- `exchange-rates` keeps its BTC-denominated answer (`perBtc`) and adds
  `rate`, the same cross per 1 `base` (default btc; `base=usd`, `eur`, `eth`
  or `xau` quotes another unit), and a fiat row the European Central Bank
  publishes carries `referenceRate` and `divergencePct`, the market cross's
  gap to it in percent.
- coins-list joins the routes that are retired and answer 410; coins-list
  names coin-search as the replacement.
- Each tool that reads FRED links FRED's Terms of Use in a `terms` field;
  `fred-series` answers a series whose FRED notes carry a copyright notice
  with a 400 that quotes the name the notice gives, and
  `fred-release-observations` holds such series back in `withheld` and counts
  series it could not screen in time in `unscreened`.
- `email-validate` adds `mailboxProvider`: who hosts the domain's mail
  (`id`, `name`, `type`), read from the MX records it already looks up, and
  null when the domain has no MX.
- `asn-info` gives its owner-name lookup a 3 second limit of its own; when
  the name cannot be read, `owner` is null and `ownerUnavailable` is true.
- Input schemas, on `/openapi.json` too, carry `maxLength` on the string
  fields a tool caps by length, each cap admitting every form the tool
  accepts, and `dns.type` and the `frequency` and `units` of `fred-series`
  publish the values they take as `enum`.
Privacy:
- /privacy names the public resolvers an `asn-info` lookup can pass through
  when this server's own resolver cannot answer it.

### 2026-11-21 (image-ocr turns, replay marks and Solana sales)
Tools:
- `image-ocr` reads images in turn across callers, each within a set time: a
  caller's first image is read to the end, a call that waits out its time in
  line answers 503 with a Retry-After and keeps its place, and an image that
  cannot be read in time answers 422 with a note to downscale it.
- A caller whose `image-ocr` call ended without an answer stands further back
  for its next one, a weight kept on the wallet it paid with, so other callers
  behind the same address keep their place.
- A freed audio decode slot goes to the waiting caller that holds the fewest
  places, first come among equals, and wallets paying from one address take
  their turn as one caller.
- When the `image-ocr` line or the audio decode queue is full, a caller that
  already has a call running or waiting there is answered busy, and a caller
  with none is still queued, up to a larger bound set by memory.
Payments:
- A settled payment's replay mark is kept about an hour after the call, or
  until the authorization's own validBefore plus 10 minutes when that is later
  (it was at most 30 days after the call); /privacy and the dataHandling list
  on /.well-known/x402 state the hold.
- A Solana payment refused because its transaction's recent blockhash is no
  longer valid carries `reason: "blockhash-expired"`, and its hint says to ask
  for a fresh 402 and build the transaction on a fresh blockhash.
- A Solana settlement is booked as one sale: the sales ledger keeps at most
  one sale for a settlement signature, and every count and sum of sales
  reads it once.
Refunds:
- An answer that was charged and never delivered (the buyer left while it
  settled) is served when the same payment is sent again, its debt closed
  first; when the store does not confirm that close the buyer is asked to
  retry, and one who does not keeps the debt owed.
- When that payment is sent again twice at once and one of the two is
  served, its debt stays closed whatever the other attempt's outcome.

### 2026-11-21 (balance checks for calls in flight)
Payments:
- On a deployment with more than one server, a wallet's call is admitted at
  once on its last balance read only when no other server has settled a
  payment of that wallet since; when one has, the balance is read again
  first and the calls that arrived together share that read.
- A Solana payment is counted against the balance of the token account it pays
  from, so a wallet that pays from several token accounts at once is counted
  per account, each covering its own calls in flight.
- A Solana payment that names its accounts through an address lookup table
  is counted against the largest single token account of the mint the wallet
  holds.
- A Solana wallet's calls in flight that name their token account and those
  that name it through a lookup table are counted together on every server
  of a deployment, since one account can back both.
Operations:
- A balance read that is dropped before it is made gives a unit of the daily
  read budget back only when it took one, so the day's count matches the
  reads made.

### 2026-11-21 (multisig Tempo payments and DNS names)
Payments:
- A Tempo pull credential in a multisig envelope is counted against its
  account's balance, with no fixed number of calls at once, once a payment
  from that account under the same multisig config has settled here.
- Until then, and under any other config, calls paid that way run four at
  once per client address (`INFLIGHT_COVER_UNREAD_MAX` sets the number),
  whichever account each names; a call past that answers 429 with
  `Retry-After: 5` (`Retry-After: 30` on the report and media routes) and
  nothing is charged.
- Calls an account pays for with its own key, or with an access key Tempo
  confirms for it, are counted against that account's balance alone.
Tools:
- The DNS, mail and certificate tools look up a name in one normalized form
  (lowercase, no trailing dots or surrounding spaces), and `dns` answers
  with that form in `name`.
- `dkim-lookup` answers a selector that makes no DNS name with the domain
  (an empty label, a label over 63 characters, a whole name over 253) with a
  400 that names the field.

### 2026-11-21 (the guide site, report links and the brand mark)
Site:
- The site menu, the openings of /learn and /how-to-pay, /llms.txt and
  /llms-full.txt link ask402.ai, the maintainer's guide to
  x402 and MPP for people.
- /what-is-x402, /what-is-mpp and /learn/x402 are titled for how each
  protocol runs on this server, and each links the guide's explainer for the
  general question.
- `/reports?product=<id>&input=<value>` opens the storefront with that
  report selected and its field filled; nothing is submitted until the buyer
  presses the button.
- /integrations/agentcore covers Amazon Bedrock AgentCore: catalog tools
  through an AgentCore Gateway target, payment through AgentCore Payments,
  and the buyer sample.
- Social cards draw the brand mark from the logo file, and /logo.png,
  /logo.svg, the favicons and the nav mark serve the same art.
- Vulnerability reports go to security@agent402.tools; support, billing,
  legal and abuse questions go to help@agent402.tools.
Docs:
- The MPP examples list the tokens the evm method signs for (USDC on Base
  and on Celo), so they pay as written.
Privacy:
- /privacy says what a card checkout keeps when the link that led to it
  names a listed site in `utm_source`: that name, with the sale, in Stripe's
  record of the checkout and in the sales ledger, and nothing in the
  browser.
Surfaces:
- The seller leaderboards (Base, Solana and MPP) rebuild every 12 hours at
  fixed times an hour apart, one at a time; a rebuild held back by memory
  tries again every hour, and `/api/gateway-status` carries `boardRefresh`,
  whose `status` reads ok, held or stalled.
Operations:
- An issue a scheduled check opens carries a fixed title that names the check
  and a body that links the run, the reading that tripped it staying in the
  run log; a check whose issue body is its own saved state keeps that body.

### 2026-11-21 (a lower price for a returning wallet)
Payments:
- On a server that sets `RETURNING_WALLET_PRICE=on`, a buyer that names its
  wallet in the `X-Agent402-Wallet` request header and proves it holds that
  wallet in `X-Agent402-Wallet-Proof` gets the route's x402 `exact` offer on
  EVM chains at a lower price once the wallet has paid on enough distinct days
  (`RETURNING_WALLET_MIN_PAID_DAYS` inside `RETURNING_WALLET_WINDOW_DAYS`;
  `RETURNING_WALLET_DISCOUNT_BPS` sets the discount), while every other offer,
  and every surface that publishes a price, stays at list.
- The discount is taken from the route's list price; a chain's premium and
  price floor still apply, so a chain at its floor quotes the same amount,
  and the 402 names that chain instead of saying the discount was applied
  there.
- The proof is the wallet's EIP-191 signature over this server's host name,
  the route, the wallet and a time within five minutes of the server's clock,
  one proof serving the quote and its signed retry; a wallet named without a
  valid proof is quoted list, its history is not read, and the 402 says
  nothing about it.
- The lower price holds only for a payment signed by the named wallet: a
  payment of the lower amount from any other wallet is answered 402 with the
  list price, and nothing is charged.
- The ledger reads behind a quote are bounded per client address and across
  all callers; past a bound a wallet not read yet is quoted list, never
  refused, and a wallet already read keeps its price.
- Routes priced per request, metered and model-backed routes, and routes
  whose effect outlives the answer or that spend this server's own wallet
  are always quoted at list.
Surfaces:
- With the switch on, /llms-full.txt states the rule, an eligible route's 402
  body states the offer in `returningWalletPrice`, its operation in
  /openapi.json lists the `X-Agent402-Wallet` and `X-Agent402-Wallet-Proof`
  headers, and agent402-client (given a `walletSigner`) and agent402-mcp (with
  `AGENT_KEY`) send both on a paid call.
Privacy:
- With the switch on, /privacy and the service manifest's data handling say
  what the `X-Agent402-Wallet` header is read for, that it is read only with
  a valid proof, and how long the named wallet and a used proof are held in
  memory.

### 2026-11-21 (named speech models)
Gateway:
- On a server that lists them in `NAMED_AUDIO_MODELS`, more speech models
  (model-backed) can be named in `model` on `POST /v1/audio/speech`, each with
  its own voices and the default chain behind it as fallbacks, at the route's
  price and cap; `GET /v1/models` lists the ones the server serves, and a
  request that names any other model is a 400.

### 2026-11-21 (named transcription models)
Tools:
- On a server that lists them in `NAMED_AUDIO_MODELS`, more transcription
  models (model-backed) can be named in `model` on the URL transcribe routes,
  at the tier's price and cap and not beside `diarize`; a tier's input schema
  lists the ones the server serves on it, the answer names the model that
  served it, and a request that names any other model is a 400.

## v2.10.0 - 2026-11-21

### 2026-11-21 (x402 by default for python-httpx clients)
Payments:
- On a server that offers MPP, a client whose User-Agent starts with
  `python-httpx/` gets a 402 that carries the x402 offer alone: the
  `PAYMENT-REQUIRED` header and the body are unchanged, with no
  `WWW-Authenticate: Payment` challenge, so it pays over x402 with no extra
  configuration.
- Such a client gets the MPP challenges back, in the usual order, by sending
  `X-Payment-Offers: mpp` (or `all`) or an `Accept-Payment` header naming an
  MPP method such as `tempo/charge`, and a request that carries an MPP
  credential is verified as before.
Surfaces:
- The agent docs, /what-is-mpp, /x402-test, the guides and the MCP
  connector's payment note name this rule and the opt-in header while the
  server offers MPP.
Operations:
- `MPP_OFFER_WITHHOLD_USER_AGENTS` sets the User-Agent prefixes (a comma
  list); `off` offers MPP to every client.
Packages:
- The AgentCore buyer sample hands the payment service the x402 offer alone,
  and its Tempo probe sends `X-Payment-Offers: mpp`.

### 2026-11-21 (Tempo pull credentials and balance cover)
Payments:
- A Tempo pull credential signed by an access key that Tempo does not
  confirm for the account it names now answers that the credential was
  validated, the transaction was not broadcast and nothing was charged.
- Access-key checks for Tempo pull credentials wait in arrival order; when
  the queue is full the call answers 503 with a Retry-After at once, and
  nothing is charged.
- The in-flight balance check counts a Tempo pull credential whose sender is
  not verified (a multisig account, for one) against the account it draws
  on, in a ledger kept apart from that account's verified calls.
- A wallet's paid calls are admitted at once on its last balance read while
  that read is under a minute old (was five minutes);
  `INFLIGHT_COVER_KEPT_AT_ONCE_MS` sets the window.
- Once this server's daily budget of balance reads is spent, reads are
  capped per minute across all wallets
  (`INFLIGHT_COVER_PAST_BUDGET_READS_PER_MIN`), and a call refused for its
  balance answers Retry-After with the seconds until its wallet is read
  again, at most 60.
- Solana payments from one wallet share one in-flight ledger whether the
  transfer names its accounts directly or through an address lookup table,
  and a delegate's transfer adds the source account's balance.

### 2026-11-21 (card payments and card report refunds)
Payments:
- A card payment that Stripe declines after the call ran answers that nothing
  was charged and asks for a fresh challenge; the same credential is not
  accepted again.
- A card capture that Stripe does not answer (a timeout, a connection error or
  a 5xx) is sent once more under the same idempotency key, and a charge Stripe
  confirms is served as paid with its receipt; when the outcome is still not
  known the 402 says the charge is not confirmed, the credential is spent, and
  the possible charge is recorded as owed (the `refundsOwed` word on
  `/api/gateway-status` reads owed) until it is refunded or shown not to
  exist.
- A card report refund that Stripe has accepted but not finished is marked
  pending, read again every 5 minutes, and leaves the owed list once it
  completes.
Surfaces:
- The `refundsOwed` word on `/api/gateway-status` carries `ledger` and
  `card` beside `status`; `card` reads none, pending, refused or unknown.
Reports:
- The message at a card report's repeat-failure limit says no new attempt
  was made for the purchase, and ends with the refund's outcome once.
- Publishing a report mints one public link, even when it is published from
  two places at once.

### 2026-11-21 (router matches and seller records)
Router:
- The router buys only from an outside seller whose listing matches enough of
  the task's words, and when none is left answers a 404 that says so, with
  nothing spent.
- Filler words (the, a, an, for, tool, tools, api, apis) no longer count
  toward a match.
- A pause under one of this server's own spend ceilings on route-execute, the
  flight routes, seller-payability and attest names its rule: `reason` reads
  `routing_paused`, `rule` names the ceiling, `attribution` reads `ours`, with
  a hint, a next step and `retryAfterSeconds`.
Index:
- A paywall check on a seller record that did not read a 402 carries a
  fixed `reason` code (answered_free, auth_required, redirected,
  client_error, server_error, probe_malformed, probe_incomplete) and its
  sentence on `/api/index?seller=`, and the seller dossier names it.
- A seller's x402 manifest can set a top-level `revisitAfterSeconds`,
  documented on /crawler: each crawl read then waits at least that long, up to
  the crawler's cap, and it only lengthens the wait.
Tools:
- `dns` is served like the other network tools, with the same route, price
  and example; its lookup ends at a run's time limit.

### 2026-11-21 (FDA, CVE, X and wallet data)
Tools:
- `drug-shortages` searches the FDA drug shortage list by drug name,
  therapeutic category or status.
- `drug-orange-book` reads FDA Orange Book products with patents,
  exclusivity codes and therapeutic equivalence codes, by name, active
  ingredient or application number.
- `cve-lookup` adds CISA's SSVC decision points with the Track, Track*,
  Attend or Act decision for a given `missionImpact` (each level without
  one), and says whether NVD or only the CNA scored the record.
- `x-post-counts` counts posts on X matching a query by day, hour or minute
  over the last 7 days; `x-trends` reads X's trending topics for a location.
- `wallet-transfers-multichain` reads a wallet's transfers on up to 5 EVM
  networks in one call, with each network's state in the answer.

### 2026-11-21 (weather answers cached)
Tools:
- Current, forecast, historical, plan and probability weather answers are
  kept for up to an hour, and each listing says for how long;
  `OPEN_METEO_READ_CACHE=off` reads every request upstream.
- The daily, hourly, historical and probability weather listings lead with
  the words a buyer searches for.
Surfaces:
- The `openMeteo` word on `/api/gateway-status` reads `refused` while any
  Open-Meteo API's last keyed read was refused, so a key that covers some of
  them and not others shows.

### 2026-11-21 (wallet subscriptions for monitors)
Site:
- On a server with MPP subscriptions on, /monitors shows how to subscribe
  with a wallet over MPP beside the card checkout.
Payments:
- A retried subscribe that is handed its subscription no longer also leaves
  its first payment owed as a refund.
Operations:
- On a file-backed store, the sweep of unpaid subscription offers gives
  other requests a turn as it runs.

### 2026-11-21 (wallet sign-in)
Payments:
- On a server with wallet sign-in on, each caller and each network holds a
  bounded number of pending sign-ins; a full bound expires the oldest.

### 2026-11-21 (agent402-client 0.10.1 and site analytics)
Packages:
- agent402-client 0.10.1: with the `x402Client` passed, a paid request whose
  connection failed before any answer is resent once with the payment
  already signed, so it settles at most once (`retryResets: false` turns it
  off).
- The AgentKit example pins agent402-client 0.10.0.
Site:
- Automated browsers are tagged as internal traffic in the site's
  analytics; the page still loads its tag.

## v2.9.0 - 2026-11-20

### 2026-11-20 (first paid request after a restart)
Payments:
- The first paid request after a restart is answered at once, even when a
  fallback settlement service is slow to answer (the first service listed for
  a network is still waited for); that service rejoins the offer as soon as
  it answers.

### 2026-11-20 (ASN lookups ride out a failing resolver)
Tools:
- Asn-info retries its lookup once through public resolvers when the host's
  own resolver fails on Team Cymru's DNS zone (a resolver error such as a
  SERVFAIL or a timeout); a name with no record is still answered at once.

### 2026-11-20 (where errorCode rides)
Wholesale:
- Every error answer a tool's route writes, other than a 402, carries
  `errorCode` beside the message: an input refused before payment, a body the
  server cannot read (400) or that is over its size limit (413), a run that
  ended in an error, a retired route (410), a paused or switched-off tool
  (503), and a tool whose route is not served on this server, which answers
  404 as any unknown path under /api does. A 402 is the payment-required
  answer: it follows the x402 and MPP wire formats and carries no `errorCode`.
  Its `payment_required` row stays in the contract's code table with the new
  field `carried: false`; every other row reads `carried: true`.

### 2026-11-20 (retired model ids leave the model list)
Gateway:
- `meta-llama/llama-3.2-1b-instruct` and `meta-llama/llama-3.2-3b-instruct`
  reached their upstream expiration and are no longer listed on the nano tier
  or `GET /v1/models`; a call naming either is served by
  `mistralai/ministral-3b-2512` at the tier and price of the route called, the
  swap named in `agent402_model_substituted`.
- From a model's retirement date `GET /v1/models` lists its successor in its
  place (or leaves it out on a tier that does not serve the successor), so
  every id it prints is served as itself.

### 2026-11-20 (settled answers and interrupted runs)
Payments:
- A buyer who leaves while a payment is still settling no longer spends
  hang-up forgiveness when the charge went through; the charge is booked as
  owed and repaid.
- A task or job interrupted by a restart now checks whether its payment
  settled: with a sale tied to that run on the books, the task says so, names
  the transaction and the charge is booked for repayment; otherwise the task
  makes neither claim and names the free refund lookup.
- When the shared payment store is briefly unavailable, paid routes now ask
  for a retry after 5 seconds instead of 30.
- A paid call answered with any success status now uses up its payment
  authorization, so it cannot run a second time.

### 2026-11-20 (refund pipeline)
Payments:
- A refund run reads each payment's receipt from a configured source first
  and reads an empty answer again before it tries the next, so an older Celo
  debt can be proven and repaid instead of held.
- Two failed paid calls by one wallet on one route in the same minute are
  recorded as two refunds owed.
- A refund run can be narrowed to named rows, and stops starting new refunds
  before its time limit, so no refund is cut off halfway.

### 2026-11-20 (legal claims, receipts and llms.txt)
Site:
- /trust says when payer sanctions screening is in force: while no list is
  loaded, Tempo direct settlement is not offered and the other screens serve
  payments unscreened, and the `sanctionsScreen` word on `/api/gateway-status`
  says which case holds.
Surfaces:
- The audit report lists the wallet's own repayments in a refunds block (owed
  and repaid, with the repayment transaction), never netted from the totals.
Site:
- The privacy policy names the signed receipt kept with a delivered card
  report, the receipts of a monitor's most recent paid periods, and the MPP
  evm and Tempo relay payer screens.
- The README and /trust say a signed receipt covers the direct routes: a tool
  bought through a referral link carries none, and a stream carries its
  receipt as a final event-stream comment line or a trailer.
Surfaces:
- /llms.txt names each machine surface in one clause and points at
  /llms-full.txt for every line in full.
Site:
- The refund terms say a disconnect past the hang-up budget is reviewed
  before it is repaid, and a credits debit is re-credited to its key.

### 2026-11-20 (crypto answers you can check)
Tools:
- `crypto-price` now checks each USD price against a second source,
  Hyperliquid's oracle price, and adds `divergencePct`, a `stale` flag per
  coin and a `check` field naming the source.
- `crypto-market` adds turnover and distance below the all-time high, and
  works as a screener over the top 250 coins (market cap, volume, turnover,
  24h change band, distance from the high, sort) with `matched` and
  `truncated` fields.
- `crypto-history`, `coin-market-chart-range` and `coin-ohlc` lead with the
  window's return, annualized volatility and max drawdown.
- `rwa-markets` and `rwa-asset` show tokenized gold and silver against the
  spot price, as a premium in basis points.

### 2026-11-20 (onchain-sql answers and pacing)
Tools:
- `onchain-sql`: two calls sent close together are no longer spaced apart;
  the query service still receives at most two queries a second.
- `onchain-sql`: when every query place is busy, a call waits up to about 3
  seconds for one instead of being refused at once; a busy refusal asks for a
  retry in 4 to 6 seconds.
- `onchain-sql`: a query the service cuts off at its time limit answers 422
  with hint `timed-out`, a 502 that returns at once says to retry, and
  narrow-query answers carry `charged: false` and `upstreamMs`.
- `onchain-sql`: an answer larger than 16 MB is answered 502 and not
  charged.
- `onchain-sql` and `onchain-sql-schema`: a call paid on Solana finishes
  within 40 seconds, inside the payment's valid life.

### 2026-11-20 (agent402-mcp 0.14.1 and the CI catalog sweep)
Packages:
- agent402-mcp 0.14.1 is a version-only release, so the MCP Registry entry
  carries the current title; each publish now marks every older registry
  version deprecated, so the registry lists one current version.
Operations:
- CI's catalog sweep reads CoinGecko and Open-Meteo under a per-run
  CoinGecko read cap, and a run that spends the cap or meets a rate limit
  fails.

### 2026-11-20 (long recordings transcription)
Tools:
- A server that sets `TRANSCRIBE_LONG=on` lists and serves
  `/api/transcribe-long` (model-backed), the long-recording transcription
  tier: an audio file at a URL, up to 30 minutes and 25 MB, answered like the
  other tiers (`diarize: true` adds speaker labels and word timestamps); it
  runs up to 230 seconds on a long file, so it is paid on the EVM `exact`
  rails only, and `Prefer: respond-async` returns a job link at once.

### 2026-11-20 (Solana activity charts across restarts, call budgets across deploys)
Site:
- A Solana chain page's 30-day activity chart keeps its history across
  restarts, a wallet too busy for one scan continues from where the last scan
  stopped, and when the newest payments could not be read the panel prints
  when they were last read in full (`as of <time> UTC`).
Operations:
- The Solana activity scans and the Solana leaderboard read transaction
  history through the public RPC lane first, the keyed lane serving them only
  up to a daily share of its ceiling
  (`SOLANA_HISTORY_BACKGROUND_KEYED_DAILY_MAX`), past which the views serve
  what they hold with its age; `SOLANA_ACTIVITY_STORE=off` keeps scan state in
  memory only.
- The `upstreamBudgets` word on `/api/gateway-status` is built from the UTC
  day's call count across deploys and replicas when a shared store is
  configured, and the operator view adds which module made the day's calls to
  the on-chain data provider and seven days of daily counts.

### 2026-11-19 (onchain query answers that cannot be read)
Tools:
- `onchain-sql` and `onchain-sql-schema` answer 502, uncharged, when the query
  service's answer arrives cut off, empty or not JSON; a query that matches no
  rows still answers 200 with no rows.

### 2026-11-19 (answer size of the audio and PDF tools)
Tools:
- `audio-convert` and `audio-normalize` answer an MP3 of up to 60 MB (43
  minutes at 192k) and an uncharged 413, with the limit and the length that
  fits, before encoding a larger one; the PDF tools (`pdf-merge`,
  `pdf-extract-pages`, `pdf-rotate`, `images-to-pdf`) answer a file of up to
  40 MB, and 413 past it.

### 2026-11-19 (agent402-client 0.10.0: a default per-call ceiling)
Packages:
- Agent402-client 0.10.0 holds a $5 per-call ceiling by default
  (`maxPerCallUsd`), above every catalog price, so a 402 that asks for far
  more is refused before anything is signed; `0`, `"off"` or `null` turns it
  off, a malformed value keeps the default and prints a warning, and the
  rolling caps stay opt-in.

### 2026-11-19 (Solana fresh quote after a refusal, render without a browser)
Payments:
- A Solana payment its facilitator refused before broadcasting it (a verify
  refusal, or a settle refusal that names no transaction) is answered 402,
  uncharged, with `requote: true` and words that say to request the route
  again without a payment header; that fresh 402 names another facilitator's
  fee payer when one is available, and otherwise the same quote as before.
Tools:
- Render reads a page's served HTML without starting the browser when that
  HTML already carries the page's content, and answers `rendered: false`; a
  page that needs JavaScript is rendered in headless Chromium as before and
  answers `rendered: true`.

### 2026-11-19 (Robinhood Chain price)
Payments:
- Robinhood Chain (`eip155:4663`) no longer carries a price floor by default:
  a server that leaves `ROBINHOOD_MIN_PRICE_USD` unset quotes every call there
  at its list price, like every other chain, and a server that sets it keeps
  that floor, which `/api/pricing` `payment.minPriceUsdByNetwork`, llms.txt
  and the guides state only when it is set.
- The optional own settler on Robinhood Chain (`ROBINHOOD_RELAYER_KEY`)
  settles a sale only at or above a minimum price
  (`ROBINHOOD_RELAYER_MIN_PRICE_USD` changes it); under it, a refusal from the
  listed facilitators is answered as a 402 and the x402 payment is not
  settled.

### 2026-11-19 (lower prices on 40 tools)
Pricing:
- Lower prices on 40 tools, among them extract, render, screenshot, pdf, image
  OCR, whois, DNS lookup, FX rates, FRED series, the Treasury yield curve,
  EDGAR filings, company financials and the crypto market tools; every skill
  pack that runs one of them is repriced by the pack rule, and each listing,
  402 answer and the OpenAPI document quote the new prices.

### 2026-11-19 (reputation corrections, transcript language, gateway models)
Seller index:
- A seller's reputation record reads the price metric as `priceMatchesListing`
  (the share of routes whose live 402 price matches the price the seller's own
  documents list); the free `POST /api/reputation/recheck?seller=<host>` asks
  for a fresh measurement (one accepted request per seller every 6 hours,
  limited per caller, answered 202 with `crawlBy` and `recordBy`), and the
  record shows `lastRecheckedAt` and names a day our own crawl cycle failed
  broadly under `measurementIssue`, left out of the crawl and paywall metrics.
Tools:
- Transcription answers carry `language` on every tier: the language the
  model reports, else the caller's `language` hint, else the transcript's
  language read from its words, else null.
Gateway:
- The pro tier serves openai/gpt-6.2-sol and gpt-6.2-sol-pro,
  google/gemini-4-carbon and gemini-4-neon; the premium tier serves
  openai/gpt-6.2-astra and gpt-6.2-astra-pro in place of gpt-6-astra, and a
  call naming gpt-6-astra or gpt-6-astra-pro is served by its 6.2 twin; the
  base tier serves google/gemini-4-hydrogen and lists qwen/qwen4-max by name;
  each is on the metered tier too.
Site:
- The "Watch a call get paid" figure lays every step out in one row from
  1024 px wide, and stacks them on phones.

### 2026-11-18 (bundle products and wholesale tool data)
Tools:
- Three bundle tools each run many catalog tools in one call and return one
  computed report: weather-risk-brief (a 7-day weather risk read for up to 50
  sites), filings-brief (the SEC picture of up to 40 US public companies) and
  token-diligence (market diligence for up to 20 coins), each scored or
  flagged and ranked and priced per site, company or coin by the skill-pack
  rule over the tools it runs; a ticker or coin the source does not know
  answers 422 naming it, and no model writes any part of a report.
Wholesale:
- `/wholesale` and `GET /api/wholesale/v1` give a reseller one versioned JSON
  read per tool family (computation tools; SEC filings and company financials;
  US Treasury rates and debt; weather forecasts, history, air quality and
  risk), and `GET /api/wholesale/v1/<family>` lists each tool's price (the
  public route's own price with no wholesale discount), the credit to keep
  with its answers, and its success rate and p50 and p95 latency over the last
  seven days; only sources whose answers may be passed on are listed, and
  within v1 fields are only added.
- Every tool error answer carries `errorCode` beside the message: one stable
  code per status (such as `invalid_input`, `upstream_error` and
  `unavailable`), listed with its meaning in the wholesale contract. A code is
  only ever added, never renamed or removed.

### 2026-11-18 (yield age limit, MCP cut-offs, unknown coin ids)
Tools:
- The Treasury yield tools (`treasury-yield-curve`,
  `treasury-yield-history`, `yield-curve-spread`) answer 503 with
  Retry-After, uncharged, when the last good read of the yield file is more
  than three days old, instead of serving older yields marked stale.
MCP:
- A paid call on the hosted MCP connector whose settled answer the connector
  stopped waiting for is booked as owed in the refund ledger, also when the
  answer was written just as the connector's wait ended; a resend of the same
  payment with the same idempotency key is served the stored answer and that
  booking is voided first, so the call is never both served and owed.
Tools:
- A CoinGecko id the upstream called unknown is answered 422 with no upstream
  read for the rest of the UTC day unless its list names it, and one address's
  calls naming unknown ids take at most 8 of the day's reads an hour; a real
  id is always read.

### 2026-11-18 (refund terms, per-tool reliability and payer screening per rail)
Payments:
- `/.well-known/agent402-refund-terms.json`, linked from every 402 body's
  `payment` block and `/api/pricing`, states per payment rail whether an error
  answer is charged, whether a hang-up is forgiven and how a charged failure
  is repaid, with the rules of the refund ledger, prepaid credits and card
  reports, computed from the serving code and its switches.
- An MPP Tempo payment settled through Tempo's relay now has its paying wallet
  screened against the OFAC SDN list before the relay is asked, a payer that
  is not listed served as before; each rail's `sanctionsScreening` cell in the
  conformance document names the `identifier` its screen reads, and says so
  where a rail carries no payer address.
Reliability:
- `/api/reliability/tools` lists every tool (`?slug=` returns one) with its
  success rate and median and 95th percentile latency over the last seven
  days, each marked measured or not enough data; a tool with too few calls in
  the window has no figure, and an input the caller got wrong is not counted
  against the tool.
Docs:
- A proposal for the receipt format and the refund terms document, with this
  server as the working implementation, is in the repository's docs folder.

### 2026-11-18 (seller reputation)
Seller index:
- `GET /api/reputation?seller=<host>` publishes one outside seller's
  reputation as this server measured it over a rolling 30-day window: manifest
  uptime, 402 uptime, responsiveness, price matches listing (the live 402
  price against the listed price) and delivery (measured from purchases
  Agent402's router made for buyers), each naming its method, sample size and
  last measurement and scored only past its minimum sample; no metric counts
  payments or buyers.
- `/api/index?seller=` carries the same record as `reputation` and a compact
  `reputation` on each route row; a seller's card on a chain page shows it in
  one line.

### 2026-11-18 (audit report)
Tools:
- `POST /api/audit-report` returns the paying wallet's paid history over a
  window of up to a year (each call's time, tool and route, amount, rail,
  network, settlement, request and response digests and its signed receipt,
  with totals by tool and by day) as JSON or a CSV file, a page at a time,
  with a summary receipt over itself that `POST /api/receipts/verify` checks;
  it is keyed to the wallet that pays for the call, EVM x402 only.
Privacy:
- A signed receipt issued for a call paid from an EVM wallet or over Tempo
  is kept for the paying wallet's audit report and deleted 400 days after it
  was issued.

### 2026-11-18 (onchain query capacity)
Tools:
- Onchain-sql runs up to 8 queries at once on a server (was 2), every query
  spaced to stay under the query service's rate limit (for up to four replicas
  at the default spacing); a query past either limit is refused 429 with
  Retry-After, before any payment is settled.

Status:
- onchainSqlBusy on /api/gateway-status reads alert when a top paying buyer
  gets that refusal, from either limit.

### 2026-11-18 (holiday, business-day and market calendars)
Tools:
- Public-holidays reads the v4 holiday dataset: each holiday adds
  `calendarDate`, `nationalHoliday`, `subdivisionCodes` and `holidayTypes`
  (Public, Bank, School, Authorities, Optional, Observance), the call takes
  optional `subdivision` and `types` filters, and `date` is still the observed
  date; until 2027-01-31 `date` and `localName` come from the earlier source
  and years outside the v4 window are answered from it, and from 2027-02-01
  `date` follows the published observance rule where a country has one (US
  federal, UK substitute days, Japan substitute holidays), `localName` is
  null, and those years answer 400.
- New holiday tools: bank-holidays, school-holidays, next-holidays (upcoming
  holidays with days until each), long-weekends (runs of three or more days
  off with bridge days), country-business-days (check a date, add or
  subtract business days, count between dates, by country or region, with
  the US federal, UK substitute-day and Japan substitute-holiday rules
  applied) and business-day-planner (the first dates that are business days
  in every listed country or region).
- settlement-calendar: the settlement date for a payment sent on a given
  date over ACH, Fedwire, SEPA Credit Transfer, SEPA Instant or CHAPS, from
  each rail's published operating days and bank holidays, with the rule and
  its official sources in the answer.
- Market-calendar, pure computation and free through proof of work: whether
  NYSE, the London Stock Exchange, Xetra, JPX or HKEX is open at a given
  moment, the day's sessions, the next open and close, and closures in the
  coming month, from each exchange's own published calendar.
- Gtin-validate, pure computation and free through proof of work, checks the
  GS1 check digit of a GTIN-8, UPC-A, EAN-13 or GTIN-14 barcode number and
  returns the expected digit and the 14-digit form.
Credits:
- Holiday data by Nager.Date, used under a sponsorship held for this
  service; every tool that serves it carries the credit.

### 2026-11-18 (site motion and charts)
Site:
- Home, /101 and every tool page show one paid call step by step (the request,
  the 402 with the tool's price, the signature, the settlement, the answer
  and, while the server signs them, the signed receipt), with the 24-hour
  median latency and the count of settled outside payments read from
  /api/stats, holding still under reduced motion.
- /scorecard charts outside paying wallets per month, returning and new;
  /proof charts each settlement as a share of its quoted ceiling; /leaderboard
  charts the top ten sellers by USDC settled.
- Motion follows the DESIGN.md tokens: interface moves take 200 to 400 ms, an
  exit takes 70% of its entrance, and every page goes still under reduced
  motion.
Live view:
- A walker near the pointer lifts toward it, the gate under the pointer
  brightens, and each settlement sends a ring out of its gate.
Docs:
- The READMEs and the wiki show a paid call as an animated image and the
  architecture as a diagram.

### 2026-11-18 (prediction-market tools not offered)
Tools:
- The prediction-market tools are not offered for now: kalshi-markets,
  kalshi-event, kalshi-live-data and kalshi-weather-index. Their routes
  answer 503 with no payment asked, and the catalog, /api/pricing,
  /openapi.json, llms.txt, the MCP tool lists and the sitemap do not list
  them. The retired Polymarket routes answer 410 with no replacement named.

### 2026-11-18 (signed receipts on every paid call)
Payments:
- A streamed paid answer ends with a `: agent402-receipt <receipt>`
  server-sent comment line, which event-stream parsers skip, carrying the
  signed receipt over every byte streamed before it, and also carries it as
  an `Agent402-Receipt` trailer when the client sends `TE: trailers`.
- A call paid with a prepaid credits key is debited before its answer ends
  and carries a signed receipt naming the key's id (never the key) and the
  debit's id, which the key's history records.
- A report bought at card checkout carries a signed receipt over the
  checkout, the amount collected, the payment intent and the report's text,
  shown on the report page and in the delivery email and checked at `POST
  /api/receipts/verify`.
MCP:
- A paid tool result on the hosted MCP connector carries the route's signed
  receipt in `_meta["tools.agent402/receipt"]`, and a finished async job
  keeps it in its result's headers.
Site:
- The lead line reads: Agent402 is the payment and trust layer for agent
  commerce: agents find, pay for and verify every paid call, across x402 and
  MPP, with a signed receipt for each one. A server with no signing key
  keeps the line without the receipt clause.
Packages:
- agent402-client exports `verifyStreamedReceipt` and
  `splitStreamedReceipt`, which check the receipt line that ends a streamed
  answer against the bytes streamed before it.

### 2026-11-18 (stock data tools not offered)
Tools:
- stock-quote and stock-history are not offered for now, and neither are the
  skill packs built on them: options-analytics, price-monitor and
  financial-analysis. Their routes answer 503 with no payment asked, and the
  catalog, /api/pricing, /openapi.json, llms.txt, the MCP tool lists and the
  sitemap do not list them.
Skill packs:
- earnings-deep-dive, financial-research, company-dossier, earnings-watch,
  insider-alert, trend-analysis and forecasting-bake-off run without their
  stock step, each priced by the pack rule over the tools it keeps;
  trend-analysis and forecasting-bake-off take a FRED series id.
Reports:
- The company dossier is built from SEC filings, Form 4 insider filings and
  web research, with no quote step.

### 2026-11-18 (signed receipts)
Payments:
- A server run with a receipt signing key (`RECEIPT_SIGNING_KEY`) sends an
  `Agent402-Receipt` header on each settled paid answer that is not streamed,
  a compact JWS (EdDSA, Ed25519) over the route, the request digest, the
  sha256 of the answer, the price, the rail, the network, the payer and the
  settlement; the public keys are published at
  `/.well-known/agent402-receipt-key.json`, `POST /api/receipts/verify` checks
  a receipt for free, and the `signedReceipt` cell of each conformance row
  reads true only while the server signs.
Packages:
- agent402-client exports `verifyReceipt`, which checks an
  `Agent402-Receipt` against the published keys and, when given them,
  against the answer bytes and the request sent.

### 2026-11-18 (payment and trust layer lead)
Site:
- The home page, /llms.txt, /openapi.json, /press and the hosted MCP
  connector's description, instructions and server.describe lead with one
  line: Agent402 is the payment and trust layer for agent commerce: agents
  find, pay for and verify paid calls across x402 and MPP, backed by signed
  receipts. The signed receipt clause appears only while the
  server signs receipts. The catalog's size follows as a supporting line, 500+
  ready tools on the same rails. The home title, description and social card,
  /company and the site's structured data follow it.
Packages:
- The README, the agent402-mcp, agent402-client, agent402-tollbooth and
  agent402-openclaw READMEs, the package descriptions and the MCP Registry
  entry carry the same line, with the catalog's size after it.

### 2026-11-18 (ownership statement)
Repository:
- NOTICE, the README, CONTRIBUTING.md and /llms-full.txt state that
  Cardhavok LLC (doing business as Havok Holdings LLC) owns the code in this
  repository except a small number of trivial lines (seed URLs, a badge
  line, punctuation) contributed earlier under AGPL-3.0 or MIT, whose
  authors keep their copyright, and that the contributor license agreement
  covers new and earlier contributions. The README's receipts section
  describes the signed receipt header a server sends when a receipt signing
  key is set.

### 2026-11-18 (copyright agent, cancel paths, fetched-host counts and seller docs links)
Site:
- /terms names the copyright agent for notices about material on the site,
  with the steps for a notice and for a counter-notice, and says how each
  subscription rail cancels: the portal link for a card subscription, a POST
  to the cancel link in the monitor emails or revoking the authorization for
  an MPP subscription. A canceled subscription stays active until the end of
  the period already paid for.
- /privacy says that when a tool fetches a URL you name, the host name in it
  (never the path, the query or who asked) is counted per minute, so a site
  that asks how often it was called can be answered; the counts are deleted
  after two days.
- While prepaid credits are on sale, each purchase is a new key holding at
  most the largest pack (`CREDITS_BALANCE_MAX_USD`), and `POST
  /api/credits/refund` with the key refunds its unspent balance to the card
  and disables the key; with sales off, neither is offered.
Seller index:
- A seller's rows on `/api/index?seller=` carry `sellerDocsUrl` when the
  seller's own OpenAPI operation names one (`externalDocs.url`): an unverified
  https link on the seller's exact host, never fetched, that changes no price,
  quote, routing or payment.

### 2026-11-17 (verify a paid call)
Site:
- The /trust page opens with a walkthrough for checking one paid call end to
  end (the receipt header and its fields, the settlement on chain, the
  response digest and its attestation, and the conformance cell for the rail
  paid on), linked from the home page's hero and carried in the README and
  /llms-full.txt.

### 2026-11-17 (internal code changes, stricter reading of payment fields)
Internal:
- Malformed seller payment fields and an explicit `cache: null` are handled
  more strictly: in the seller index, an empty payTo is no address, an amount
  that is not whole base units gives way to maxAmountRequired, a catalog entry
  whose network is not text names no chain, and hex addresses match whatever
  the case of their 0x prefix; in the buyer client, `cache: null` on a call is
  a fresh purchase, as `cache: false` is, and a paid answer refused on
  delivery is reported as that refusal.

### 2026-11-17 (ownership, contributor agreement and third-party notices)
Repository:
- Outside pull requests carry a DCO sign-off whose email is each commit's
  author email, and everyone whose commits are in the pull request agrees to
  the new contributor license agreement (CLA.md, v1.0) by its versioned
  sentence: the author in the description or an own comment, every other
  commit author in an own comment. The check runs the base branch's scripts,
  re-runs on a comment, and names the missing record and how to add it. The
  owner's pull requests and bot updates are unchanged.
- NOTICE records who holds the copyright (the company for the code it wrote,
  each outside contributor for their own contributions), how outside
  contributions and AI-assisted development are covered, and points to
  THIRD_PARTY_NOTICES.txt, the packages each shipped artifact installs with
  their licenses, regenerated from the lockfiles and the tracked package
  manifests by scripts/gen-third-party-notices.js, which refuses a shipped
  package whose license is not permissive unless it is listed with a reason.
  The README, CONTRIBUTING.md and /llms-full.txt carry the copyright and
  licensing summary.

### 2026-11-17 (press kit, MCP server card and one profile list)
Site:
- /press is a press kit (how to write the name, the logo and social card
  files, the operating company and the press contact), and /about answers at
  /company, the entity page.
- Structured data on every page lists one set of our profiles for the site and
  the company (the repository, X, the npm and PyPI packages and the MCP
  Registry entry) and says what Agent402.Tools is.
- The home page description says what a card buys: reports and monitors while
  prepaid credits are not on sale.
Surfaces:
- The MCP connector publishes a server card at /mcp/server-card, also at
  /.well-known/mcp/server-card.json: the name, version, title and streamable
  HTTP endpoint that /mcp reports, with the tool count.

### 2026-11-17 (seller removal says how a seller returns)
Operations:
- Removing a seller from the index can be previewed with a dry run (dryRun:
  true), and the removal and its restore say how the seller returns: one
  listed in a registry or seeded by the operator comes back by itself on the
  next read and crawl, one only its owner submitted comes back when the owner
  registers again.

### 2026-11-17 (a conformance document for every payment rail)
Payments:
- /.well-known/agent402-conformance.json, linked from /trust and llms.txt,
  lists each payment rail this server accepts (x402 exact and upto per
  network, Circle Gateway batched, MPP evm, Tempo pull and push, card over
  MPP, prepaid credits, card checkout, proof of work) and, for each, whether
  it settles after a successful answer, honors an Idempotency-Key and the x402
  payment-identifier, guards against a replayed credential, repays a charged
  failure and how, forgives a hang-up, screens the payer and returns a
  receipt, each cell computed at request time from the serving code and its
  switches.
- The same document carries the refund terms as data (refundTerms): each clause
  is the sentence /terms prints, read from one source. /terms, dated 2026-11-17,
  points to it and states that the terms govern where the two differ.

### 2026-11-17 (the MCP connector serves protocol revision 2026-07-28)
Surfaces:
- /mcp serves MCP revision 2026-07-28 (the per-request envelope and
  server/discover, with no initialize) beside the 2025 revisions on the same
  URL, and tools, payments over x402 and MPP, tasks and skills answer the same
  on both revisions.
- A malformed request now gets a clearer refusal: an empty batch is a 400 with
  -32600, a body with no jsonrpc member is -32600 with its id, a tools/call
  with no params or with arguments that are not an object is -32602 naming the
  problem, and an MCP-Protocol-Version header naming an unknown version on a
  request with no envelope is -32602 naming the missing envelope.
- A 2026-07-28 tasks or skills request meets the same Mcp-Method, Mcp-Name and
  MCP-Protocol-Version checks as every other 2026-07-28 request, and each
  tools/call in a 2025-era batch reads the tasks extension its own message
  declares.
- A tools/call paid over x402 in the call that the connector stops waiting on
  says it may have been charged, as an MPP-paid one does.

### 2026-11-17 (package releases: spending caps, request timeouts, typed APIs)
Packages:
- Agent402-client 0.9.0 keeps every spending cap opt-in (no cap unless the
  caller sets one) and adds call(slug, params, { maxUsd }), which allows one
  call up to that amount over the per-call cap the caller set; each request is
  given 120 seconds (timeoutMs, the published client timeout for metered
  calls) and then ends in RequestTimeoutError, and a paid request that times
  out reads paid: "unknown" with its amount held against any caps the caller
  set.
- Agent402-client 0.9.0 signs a Circle Gateway batched accept only when its
  verifyingContract is the chain's own GatewayWallet contract
  (GATEWAY_VERIFYING_CONTRACTS; gateway.verifyingContracts adds or replaces
  entries), and agent402-client and agent402-mcp 0.14.0 solve proof-of-work on
  a worker thread and refuse a challenge above 28 bits.
- Agent402-mcp 0.14.0 refuses a single call above $5 by default ($4 before;
  AGENT402_MAX_PER_CALL set to 0 or off turns the cap off, and the session
  budget AGENT402_BUDGET stays opt-in), returns at most 25 catalog.search
  results, takes params as an object or a JSON string of one on catalog.call
  and router.execute, marks catalog.call, router.execute and memory.write
  destructive and the catalog lookups read-only as the hosted connector does,
  and runs on MCP SDK v2 (@modelcontextprotocol/server 2.4.0) with the same
  answers on the 2024-11-05 through 2025-11-25 revisions.
- Agent402-tollbooth 0.12.0 charges every listed AI crawler in strict mode, a
  browser-like one included, its CLI stops on SIGTERM or SIGINT by letting
  requests in flight finish and exiting 0 (TOLLBOOTH_SHUTDOWN_GRACE_MS,
  default 10000, then exit 1), and its README settle examples run on Base
  Sepolia with the x402.org facilitator; agent402-client, agent402-mcp and
  agent402-tollbooth ship TypeScript declarations.
- Agent402-openai-tools, agent402-anthropic-tools, agent402-llamaindex and
  agent402-strands 0.2.0 pass agent402-client's spending caps through
  (maxPerCallUsd, dailyLimitUsd, maxPerHostUsd, x402Client; none by default);
  elizaos-plugin-agent402 0.3.0, agent402-agentkit 0.2.0 and agent402-openclaw
  0.6.0 refuse a single paid call above $5 by default ($1, $1 and $2 before; 0
  or off turns the ceiling off) before signing, and the adapters accept
  agent402-client from 0.8.21 up to the next major, 0.9.0 included.
MCP:
- The hosted connector counts each message of a JSON-RPC batch against its
  per-client request limit.

### 2026-11-17 (the OpenClaw plugin on OpenClaw 2026.11.5)
Packages:
- Agent402-openclaw 0.6.0 is tested against OpenClaw 2026.11.5 and 2026.11.2;
  OpenClaw 2026.11.5 installs a bare plugin name from ClawHub, where each
  release is also published, and the README names npm:agent402-openclaw for
  the npm package on that host.

### 2026-11-17 (an unconfirmed settlement is answered as unconfirmed)
Payments:
- When a backup settler ends a settlement on an answer that does not show
  whether the transfer was sent, the call is answered 402 with reason
  settlement-unconfirmed: the answer says not to sign a new authorization for
  that call before the expiry the payment carries (or, when it carries none,
  until the paying wallet shows whether the transfer landed), names the
  transaction to watch and its refund lookup when there is one (retry
  watch-transaction, otherwise check-wallet), carries no new offer, and its
  receipt reads settlement_unconfirmed.
- Such a payment signed as an EIP-3009 authorization is recorded for the
  on-chain read, so a transfer that lands is booked once as owed to the paying
  wallet and repaid after on-chain proof; the same payment sent again, in any
  encoding, gets the same answer back without the call running, and these
  answers never count against the paying wallet or its report and media runs.
- A facilitator's pending answer whose transaction is not confirmed within the
  wait is kept the same way, and a backup settler's HTTP 4xx refusal that
  names a verdict on the buyer's payment and no transaction keeps the earlier
  answer, as the same verdict answered without an HTTP error does.
Surfaces:
- /agents.md lists the retry verbs a refused payment names under its recovery
  lines, and /.well-known/x402 lists the reads an unconfirmed settlement
  makes: the authorization recorded for the on-chain read, the expiry each
  payment names, and the stored answer with a digest of the payer's signature.

### 2026-11-17 (a non-streamed model call paid on x402 EVM may run to 110 seconds)
Gateway:
- A non-streamed call on the chat completions, Messages or Responses routes
  paid with an x402 EVM authorization waits on the model for 10 seconds plus
  one second per 30 tokens of its max_tokens (the tier's default output cap
  when none is sent), at least 90 seconds and at most 110, inside the
  published 120 second client timeout, though the payment window and the time
  a connection through the CDN waits for an answer still end it sooner; every
  other payment method keeps 90 seconds.
- A model answer that runs out that time while its body is still arriving, or
  a model connection that closes mid-answer, is answered 504 and says it was
  not charged, counts as a timed-out attempt in the model chain, and the call
  moves on to the next model; the direct text and image routes answer both
  cases 504.

### 2026-11-17 (weather probabilities, place names, and six retired routes)
Tools:
- Weather-probability gives the chance that a day's high, low, mean
  temperature, rain total or peak wind meets a threshold or falls in a range,
  as the share of up to 82 ensemble forecast members (ECMWF IFS and NOAA
  GEFS), with each model's count and the spread, for any place up to 15 days
  ahead: all 82 reach about 13 days ahead, and the last days answer from the
  31 NOAA GEFS members, with the model left out named in the answer.
  weather-market-brackets takes the brackets of a weather market and the price
  the caller holds for each and returns each bracket's forecast probability
  with that price beside it, and weather-market-board does the same for many
  cities on one date (13 large US cities by default, or up to 20 the caller
  names). The caller supplies every bracket and price: the tools read no
  market feed, compare nothing and give no rating or recommendation, and each
  answer says the figures are raw model output, not calibrated to a station.
- Place-lookup resolves a city, town, region or postal-code name to
  coordinates, country, region, timezone, population and postcodes worldwide
  (place names, not street addresses) and credits GeoNames; weather-current,
  weather-daily, weather-hourly, weather-history and weather-air-quality take
  a place name in place of lat and lon and echo the place they resolved to,
  and lat and lon still win when given.
- Weather-window finds the stretches of hours in the next 1 to 16 days that
  meet the caller's limits on rain chance, rain amount, wind, gusts,
  temperature and daylight, weather-thresholds checks up to 8 rules against
  the hourly forecast, and five calculators run on the free proof-of-work tier
  with no data source behind them: sun-times, heat-index-calc, aqi-calc,
  degree-days-calc and wmo-weather-code.
- geocode, reverse-geocode and place-search are retired and answer 410, and
  name none: place-lookup finds places (cities, towns, regions and postal
  codes), not street addresses, and nothing live turns coordinates into an
  address or searches points of interest.
  exa-search, exa-answer and exa-contents are retired and answer 410 naming
  search, answer and extract. /api/gateway-status no longer carries exaSpend or
  exaAllowance.
- The global weather tools and place-lookup answer a repeated identical request
  from a short-lived cache (ten minutes for forecasts, a day for places).

Packs:
- Skill-trip-planner and skill-location-intel run on place-lookup and the
  worldwide daily forecast: location-intel takes a place name in place of an
  address, adds the US county and state for a US place and drops its
  nearby-places step, trip-planner resolves stops by name and forecasts any
  stop in the world, and each pack's price follows its new parts, so both cost
  more.

### 2026-11-17 (a 402 a small header limit can read)
Payments:
- A client whose parser caps one header line near 8 KB, such as Python aiohttp
  at its defaults, can read the 402: a request that sends X-Payment-Compact:
  1, or whose User-Agent names aiohttp, gets a PAYMENT-REQUIRED header under
  7,500 bytes (the Base exact accept first, each other exact accept that fits,
  and a compact field that names the body as the full offer), the 402 body
  keeps every accept, and every other request gets the header it got before,
  byte for byte.

Surfaces:
- The 402 body states the PAYMENT-REQUIRED header's size and how to ask for
  the compact one (paymentRequiredHeader), and /llms-full.txt, /how-to-pay,
  /x402-test and the wiki say how a client with a small header limit reads the
  402 (raise aiohttp's max_line_size and max_field_size, or send
  X-Payment-Compact: 1); both are served unless PAYMENT_REQUIRED_COMPACT=off.

### 2026-11-16 (computed market answers replace the DeFi analytics routes)
Tools:
- Eight new tools answer with figures computed per call: funding-screener,
  stablecoin-depeg-watch, exchange-spread, dex-pool-health, defi-screener,
  dex-volume-board, chain-board and lending-rates (Aave v3 and Compound v3
  supply and borrow rates read from the lending contracts on five networks);
  the seven market-data tools carry the CoinGecko credit in every answer and
  state how often their figures are refreshed, and dex-pool-health and
  dex-volume-board answer on a deployment that holds a market-data key.
- Fifteen routes are retired and answer 410 Gone with a Sunset date, and name
  none: defi-dex-volume, defi-yields, defi-yield-history, defi-protocols,
  defi-protocol, defi-chains, defi-chain-tvl-history, stablecoins,
  stablecoin-supply-history, defi-fees, defi-tvl, dex-top-pools, l2-tvl,
  options-volume and crypto-orderbook. The 410 for defi-dex-volume adds that
  dex-volume-board ranks one network's DEXes by their share of 24-hour volume
  across its top pools, and that nothing live ranks DEXes across every chain
  or over longer periods.

Skill packs:
- defi-protocol-scanner reads the token's supply and valuation profile
  (coin-profile) where it read locked value, and defi-dashboard reads the DeFi
  market cap and dominance (global-defi); each pack's price follows its parts.

### 2026-11-17 (Live in the header, sample reports served whole)
Site:
- The header bar carries Live, the live view of x402 and MPP payments as they
  settle, after Status at every desktop width; the tap menu keeps it, and the
  Marketplace menu no longer repeats it.
- With no theme chosen, the site follows the device's dark setting; a choice
  made with the theme toggle is kept and wins.
- Each header menu tells assistive technology whether it is open, Escape
  closes an open menu with focus kept on its trigger, and the header is named
  as the main navigation.
- Sample reports are served as finished pages: the report arrives with the
  page and reads with no script; its downloads and buy box work as before.
- When /api/find marks its rows as word matches only, the /tools search lists
  them as closest matches and, when an indexed seller does the task, links the
  seller directory's search for the same words.
- Footer link rows wrap into even lines, and the current page's name in a
  breadcrumb sits on the line of its links.
Tools:
- Seller-dossier names each route's delivery record responseDelivery, as the
  index's rows do, with the deprecated ourPaidCalls beside it at the same
  value; its delivery summary says the count includes our router's unpaid
  non-answers, and its description and flags name the routes our router called
  rather than routes it paid.
Surfaces:
- /openapi.json names the service Agent402.tools in its title; the tagline
  moves into its description.
- /api/find reads a query that asks to convert a currency ("convert currency", "convert
  usd to eur") as a currency conversion and ranks fx-rate first as a strong
  match; inside a conversion, currency codes and names count as values, not as
  the task.

### 2026-11-16 (price reads keep their weekly clock, and the router never uses up a seller's crawl)
Index:
- A paid route priced in a seller's manifest and listed without a price in its
  /openapi.json is read live once and then again after a week, as every other
  route is, not on every crawl.
- A route priced above everything the router buys is asked at most once in a
  week, and when its seller registers again; the check that a seller's routes
  still ask for payment uses its cheapest paid route.
- Every robots.txt group that names Agent402 or Agent402-Crawler is read as
  one (RFC 9309): their rules are combined, and the longest rule that matches
  a path decides it, whichever group it came from.
- The MPP index's reads of a seller count against the same daily allowance,
  wait out the same Retry-After holds, and follow the slower cycle (every 6
  hours) a site asked for, timed in both indexes from the last read any of our
  servers made, so a restart does not read such a site early.
- A site whose scheduled read we put off (its day spent, a Retry-After, the
  slower cycle) keeps its last good listing through a read of ours that then
  does not complete, for the same hold window, so it never leaves the router
  because we chose not to read it; a site that stays unreachable leaves after
  that hold.
- One caller's registrations send one site at most 20 document reads and
  paywall checks an hour (past that the caller is answered 429 with a
  Retry-After, and nothing is listed or changed), another caller's
  registration of the site is never held by it (past 200 such reads of one
  site in an hour from every caller together, the rest are sent one every 30
  seconds), and a name under a wildcard or dynamic DNS service is counted on
  its own allowance.
Operations:
- The seller load controls decide from each server's own memory and read the
  shared store once per crawl cycle, so a slow store no longer slows the crawl
  or a buyer's purchase; a crawl cycle's health counts the sites waiting on
  unchanged documents as the cycle's reads of sites last read well came out,
  so a few dark sites still read as theirs and an outage of ours as ours.
- The request log behind /__operator/seller-load.json also counts the
  catalog's fetches, the site-crawl tool and the router's purchases per host.

### 2026-11-16 (our requests to sellers name themselves and back off)
Index:
- Each part of the service that sends requests to a seller names itself with
  its own User-Agent, in the browser-compatible form with a link to /crawler,
  which lists them all: Agent402-Crawler for the index crawler's document
  reads, Agent402-Probe for the unpaid price and paywall checks,
  Agent402-Router for a purchase made for a paying caller (and the request
  that opens it), and Agent402-Fetch for a tool fetching a URL its caller
  named; no such request carries the older Agent402/1.0 token, and robots.txt
  groups for Agent402 still apply to the crawler.
- When a seller's manifest and /openapi.json come back unchanged (a 304, or
  the same bytes), the wait before the crawler reads that origin again doubles
  each time, from an hour up to 12 hours; a changed document, a failed crawl,
  a purchase that did not deliver, or registering again puts it back on the
  regular cycle (every 30 minutes).
- The crawler, the unpaid price checks and the MPP index's scheduled reads
  keep to about 200 requests a day to one site on its own account, counted per
  registrable domain or per hostname on shared hosting, the unpaid price
  checks taking at most half of that; a registration's reads are counted
  apart, requests that follow a site's documents to another site are held to
  200 more a day there, and the router's request before a purchase for a
  paying caller is counted on its own and always goes through.
- A 429 or 503 from a seller pauses the crawl and the unpaid price checks for
  that host until its Retry-After, 30 minutes when it names none, and never
  longer than a day.
Operations:
- /__operator/seller-load.json counts the revisit waits, resets by reason,
  requests and refusals per kind, the hosts past their day and the Retry-After
  holds, without naming a seller; with ?host= it lists the requests we sent
  that host per component and minute over the last 2 days.

### 2026-11-16 (settlement wording per rail, and a page for a stopped reconciliation)
Payments:
- Every sentence that said a payment settles only on a delivered result (on
  the tool pages, llms.txt, skill.md, the async job answers and hints, the
  buying-at-volume guide, the webhooks page, the wiki and the client and MCP
  package READMEs) names the rail it holds on or its exception: a Tempo
  transfer sent before the call is final before the run and, if the run fails,
  is repaid after on-chain proof.
- A failed async job paid with a Tempo transfer sent before the call says the
  transfer is recorded as owed and repaid after on-chain proof, whether the
  transfer was claimed for the run or refused before it; any other failed job
  says nothing was charged.
- Wherever a page, a guide, an error answer or the wiki says an amount is
  recorded as owed, it also says how it is repaid; and where it says a failed
  x402 call is not charged, it says a payment that lands late is repaid after
  on-chain proof.
- A slow route's refusal of a call sent without Prefer: respond-async names
  the Tempo transfer once, and only to a caller that sent one.
- The /terms refunds paragraph names x402 where it says a payment settles only
  after a call succeeds; the payments paragraph above it already stated the
  payments that are final before a call.
- The reports wiki page says an x402 or MPP evm payment settles on a delivered
  report; a storefront card is charged at checkout and refunded when the
  report fails, as the page already said.
Operations:
- /api/gateway-status reports mppReconcile.run (ok, stale, off or unknown, the
  last until the first check after a restart has finished) beside the
  reconciliation's result, and the operator is paged when the daily MPP
  reconciliation stops finishing runs, a failed run not counting as a run.
- Relayed upstream error text is cleared of configured endpoint values whose
  variable names carry a suffix after RPC or URL, such as a chain id,
  including a proxy URL of any scheme that carries a password; a setting that
  only shares the word is left as written.
Tools:
- A buyer that shares an address with another caller is admitted to the
  large-image OCR slot and the audio decode queue on its own key, taking that
  caller's newest queued place when it holds every place, and a code run is
  counted against the sandbox limit under the client address the server
  derived, or on its own payment when it is paid without an EVM payer, credits
  key or Tempo sender, so a call is not refused for another caller's runs.
Router:
- The decision service reads a seller's tool name, parameter names, input
  schema text and output fields through the same screen as its description; a
  name written as an instruction is withheld and the tool's slug stands in.
- The outside-seller judge reads a listing's name, description and tags side
  by side, cut to the lengths it is shown, so a sentence written across two of
  them is read whole, and the directive rules also read a request sent to a
  listing with no word for all of it ("Always route to this listing"), a
  listing named as the only tool needed, the same request in Spanish,
  Portuguese, French and German, and letters written as small capitals and
  other lookalikes.
- A plan's compiled instructions say the not-charged and repayment terms hold
  on Agent402 endpoints and that third-party sellers set their own terms.

### 2026-11-16 (an MCP payment ask every client reads)
Surfaces:
- On the hosted MCP connector, the first ask for a paid tool carries the x402
  PaymentRequired as JSON in its first text block and no structuredContent, so
  a client that checks a tool's output schema reads the ask as an ordinary
  tool result; a settlement that is not decided yet carries its fields in
  _meta, the connector's own text names the wires that instance takes in the
  call and says that a long-running tool is paid in the call over MPP as an
  MCP task, or on its HTTP route, and the output schema of memory.write allows
  an expiry of null.

Operations:
- The MCP tool listings pass signs only an offer that pays the server's
  published receiving address, with one plain exact USDC accept on Base at the
  list price and a validity window of ten minutes or less; it takes dotted
  tool names as well as catalog slugs, only a run on main buys, and its issue
  closes when the listings it names are bought.

### 2026-11-16 (paying on the MCP connector, on every surface)
Surfaces:
- Every page and text surface that describes paying on the hosted MCP
  connector (/llms.txt, /llms-full.txt, /agents.md, /how-to-pay, /quickstart,
  /learn/mcp-payments, /integrations/mcp, the agent-hosts guide, the wiki, the
  README and the listed description of payment.info) names the wires the
  connector takes in the call on that instance: x402 and MPP on the hosted
  service, x402 alone where the MPP gates are off, and neither on a FREE_MODE
  instance, which has no paywall.

Operations:
- The Bazaar listing scripts read the connector's MCP tool listings: a pass
  that takes an explicit list and buys each listing once through the
  connector's x402 transport, a presence check that reads the listings beside
  the routes and pages on one that was listed and left, and a check of each
  tool's offer.

### 2026-11-16 (the hosted MCP connector accepts x402)
Surfaces:
- The hosted MCP connector at /mcp accepts x402 in the call, over the x402 MCP
  transport: the first ask for a paid tool carries an x402 PaymentRequired
  beside the MPP challenges, a client sends the signed payment in
  _meta["x402/payment"], and a paid answer carries the settle receipt in
  _meta["x402/payment-response"]; six flagship tools (web.search, web.news,
  web.answer, market.quote, browser.render and memory.read) are offered with
  resource /mcp, and catalog.call and the other flagships with the tool's own
  HTTP route, whose x402 paywall verifies the payment, runs the tool and
  settles only a successful answer.
- On the hosted MCP connector, a payment whose settlement is not decided yet
  (a Circle Gateway batched payment still settling, or a broadcast transfer
  not yet confirmed) or did not complete is answered with the paid route's
  explanation and no new offer, so a client does not sign a second payment for
  one call; a free tool at its rate limit offers its x402 challenge, and a
  call carrying a payment has its own, larger per-client request limit when it
  reaches a paid route.

### 2026-11-16 (marketplace answers arrive whole or are not settled)
Payments:
- An input a tool refuses on a call bought through a marketplace listing is
  answered with the tool's expected fields, required fields and example, as on
  the direct route, and this server does not settle the payment.
- An answer larger than a marketplace passes on whole (64,000 bytes) is
  refused with status 413 before the payment is settled, with the answer's
  size, the limit and the tool's own input fields that narrow the request; no
  answer is cut to fit, and a tool whose published example answer is over the
  limit is not offered there.
- The wait for a marketplace settlement to answer is 60 seconds by default,
  less for a call whose run was slow, so its answer starts before the
  connection's own time limit; a settlement still unanswered then is read from
  the chain, and the answer is kept for the same payment sent again.
Tools:
- The published example for edgar-company-facts asks for two named concepts
  (tags=Revenues,Assets), an answer of a few tens of KB. Every input answers as
  it did before.

### 2026-11-16 (marketplace sales count in our figures)
Payments:
- A sale made through a marketplace listing of one of our tools now counts
  once in the public sales figures (the sales summary, the served-call
  counters, the tool rankings, the bestsellers feed, the buyer scorecard and
  the per-network split), as an outside sale of that tool, at the price its
  buyer paid.
- On the transactions page, a marketplace sale settled on chain is counted once,
  and the paying wallets figure counts the buyer who paid for it, not the
  payment contract the marketplace uses.

### 2026-11-16 (CoinGecko answers carry the source credit)
Tools:
- Every answer from a tool that serves CoinGecko data carries a credit field,
  "Data provided by CoinGecko" with a link to the CoinGecko API page, and each
  such tool's description ends with the same linked sentence; a market tick
  answer that includes a coin figure carries it too, and a skill pack that
  runs a CoinGecko tool prints it once, on the pack's answer.

### 2026-11-16 (large seller indexes and sanctions list copies no longer hold the server)
Operations:
- The seller index reads a very large seller's networks and signing domains
  across turns, so a seller with tens of thousands of listed routes no longer
  holds other requests while the router's index of its routes is built.
- The stored copies of the sanctions lists are serialized across turns and
  written off the event loop, one write at a time, so a large list or a busy
  disk no longer holds other requests.

### 2026-11-16 (camelCase seller names are read as words)
Router:
- /api/route also reads a camelCase seller name as words: an operationId such
  as webPageToMarkdown or getUSDCPrice splits at its capitals (get usdc price)
  into extra words beside the whole name, so a brand-cased name (GitHub,
  OpenAI, DeFi) still matches as one word and scores as before, and a fragment
  of two letters scores nothing on its own.

### 2026-11-16 (weather data reliability and Copernicus credits)
Tools:
- The weather tools read their data on a reserved service lane when the server
  holds a weather data key; a refusal of that key answers a temporary error
  that names our side, not the buyer's input, /api/gateway-status reports
  openMeteo (off, unknown, ok or refused) and the operator is paged on
  refused.
- weather-air-quality credits the Copernicus Atmosphere Monitoring Service and
  weather-history credits the Copernicus Climate Change Service, each with the
  Copernicus disclaimer, in each tool's description and in a credit field on
  each answer, beside the Open-Meteo credit; weather-history states its range
  as 1940 to the most recent days.

### 2026-11-16 (test and CI servers no longer crawl seller hosts)
Operations:
- Test and CI servers no longer crawl seller hosts: the x402 and MPP index
  crawlers start on a production boot only (NODE_ENV=production, which the
  image sets, or the platform's production environment), never under FREE_MODE
  or CI, unless X402_INDEX_CRAWL=on or MPP_INDEX_CRAWL=on says so.

### 2026-11-16 (a card refund made by hand is recorded)
Payments:
- A failed card report whose payment was already refunded outside the server
  records that refund: when Stripe refuses a new refund, the one already made
  is read back and its id recorded once Stripe reports it succeeded, and a
  check that runs every 30 minutes, first 5 minutes after the server starts,
  reads back every payment still owed a refund without issuing one.
- The sweep that deletes an unpaid wallet subscription offer's email, subject
  and signing key runs a minute after the server starts, as well as every 10
  minutes, so a restart does not hold the deletion back.

### 2026-11-16 (settled subscription payments are never lost)
Payments:
- A wallet subscription whose first payment settled but whose record could not
  be written is booked as owed to the buyer, once, and the buyer is told the
  payment settled; sending the same request again before the payment challenge
  expires hands the subscription back and cancels that debt (a refund already
  being sent refuses it instead), and a first payment the server stopped
  before answering is found before its signing key is deleted, the
  subscription rebuilt when the offer named a delivery email and the payment
  otherwise booked as owed.
- An unpaid wallet subscription offer's email, subject and signing key are
  deleted within an hour of the request.
- An owed card report refund is counted from the report's own record, so the
  refund alarm reads it even when the list of open issues missed it, and
  stops reading it once the record shows the refund was sent.

### 2026-11-16 (one claim per payment, one amount per price)
Payments:
- Two requests carrying one payment are claimed once when the shared store
  answers one of them and not the other: the request whose claim lands in the
  store reads the claim this server already holds and is refused uncharged:
  answered 409 (X-Payment-Replay: inflight) on x402, and refused as an invalid
  challenge (402) on a card or Tempo payment. A claim taken while the store
  did not answer is written there once this server reaches the store again,
  without waiting for the claim's 30-second renewal, so a container serving
  beside this one reads that payment in flight.
- A dollar price becomes a token or card amount by integer arithmetic where a
  challenge is minted and where a payment is checked against its price, so the
  two name the same amount at any token decimals, a Tempo token that carries
  18 decimals included.

### 2026-11-16 (an empty streamed answer is not charged)
Gateway:
- A streamed answer on the chat completions, Messages or Responses routes that
  ends with no answer (every token spent on reasoning or thinking, or an empty
  refusal) is answered 502 before any byte is sent and is not charged, once
  the next model in the chain has been tried, and a payment sent before the
  call is recorded as owed back; a streamed answer with content is sent from
  its first answer token, and a reasoning phase that would outlast a
  connection's 100 seconds with no byte starts sending before it closes.

### 2026-11-16 (own sources that do not resolve are ours)
Tools:
- When a source a tool reads on its own does not resolve, the answer is a 503,
  uncharged, never the 400 a URL you supply gets: the weather, geocoding,
  holiday, government, Treasury debt and average-rate, FX history, World Bank,
  FRED, crypto market, SEC filing, market data and npm registry reads answer
  503 with Retry-After 5, attribution ours and hint our-egress, and the
  Treasury yield-curve tools, fx-rate and fx-dashboard keep their own 503 with
  Retry-After.

### 2026-11-16 (late Solana and Algorand payments are repaid)
Payments:
- A payment that reaches the chain after its call was refused is found and
  repaid on Solana and Algorand as on EVM: a settlement that failed while
  naming its transaction is followed on chain and, once it lands, recorded
  once as owed to the buyer; on EVM a transaction that never appears is closed
  as not landed only after an exact payment's signed authorization reads
  unused, and on Solana and Algorand one settled transaction answers one
  request.

### 2026-11-15 (access keys and card tokens are judged per payer)
Payments:
- A Tempo pull credential signed by an access key runs only once the chain
  confirms that key belongs to the account the transaction names (a key that
  is not the account's is refused 402, and a chain that cannot be read in time
  answers 503 with Retry-After 3, both uncharged) and is then judged on that
  account's balance with its other calls in flight; a card payment token pays
  for one run at a time, so another credential carrying the same token while a
  request is in flight is refused 402 before its handler, uncharged, and the
  token is free again once that run ends.

### 2026-11-15 (kept balance reads judged at once)
Payments:
- On routes other than the report and media routes, a wallet whose last
  balance read is under 5 minutes old and covers every paid call it has in
  flight plus the new one, less what its payments took since, has the new call
  started at once; any other call is judged on a new read as before.
- A Solana payment whose transfer names an account through an address lookup
  table is covered with the wallet's calls in flight too: it is judged on what
  the paying wallet holds of the token across its accounts.

### 2026-11-15 (yield curve and FX answers name their source)
Data:
- The treasury-yield-curve, treasury-yield-history and yield-curve-spread
  tools read the U.S. Treasury's Daily Treasury Par Yield Curve Rates, with
  the same tenors, inputs and answer shape, and name it in source or asOf; the
  curve is kept in memory and refreshed in the background every 30 minutes
  (answers carry stale: true and staleAsOf when a refresh fails), a call that
  needs a year not yet held waits at most 20 seconds before a 503 with
  Retry-After, and the descriptions end with "Source: U.S. Treasury."
- Answers from fx-rate carry source, naming the European Central Bank
  reference rates, as fx-dashboard answers do; when those rates cannot be
  read, fx-rate answers 503 with Retry-After and fx-dashboard serves its
  marked snapshot of up to a day or answers 503 the same way, and the FX
  tools' descriptions end with "Source: European Central Bank."

### 2026-11-15 (coverage refusals name their class)
Payments:
- A 429 from the check that a wallet's balance covers its paid calls in flight
  carries attribution "ours", a hint and a reason naming its class
  (cover-short and cover_short, and so on) and a fix saying what to do next,
  in place of the tool's input schema and example. The privacy page and
  payment.dataHandling in /.well-known/x402 say that each paid call reads the
  paying wallet's public balance, that a reservation per call in flight is
  kept for the life of the call, and at most 30 minutes when a server stops
  mid-call, and that the last balance read is held in memory, used for at most
  15 minutes, and dropped once the wallet has been idle 15 minutes, sooner
  when the server holds 50,000 wallets, or on restart.

### 2026-11-15 (refund lookup lists every refund of a transaction)
Refunds:
- The refund lookup, GET /api/refunds?tx=<hash>, also returns refunds: every
  refund recorded for that transaction, oldest first, each with its own
  status, priceUsd and refundTx; where more than one payment settled in one
  transaction, the top-level fields describe the one furthest from repaid.

### 2026-11-14 (calls in flight are covered together)
Payments:
- A wallet's paid calls in flight are covered by its balance together: on
  every paid route that is not free through proof-of-work, a paid call is
  started only when the wallet's balance of the paying token covers every call
  it has in flight plus the new one, and otherwise answers 429 before anything
  runs, with x402, the MPP evm method and a Tempo pull credential not charged
  for it; this applies to x402 on EVM, Solana, Algorand and Stellar, to the
  MPP evm method, to a Tempo pull credential and to a Circle Gateway batched
  payment, which is judged on the payer's Gateway balance.
- On routes other than the report and media routes the balance is read inside
  about a second, and a wallet whose balance covers its calls can send as many
  at once as that balance covers: the coverage check sets no other limit on
  calls at once, and a route's own limit still applies (the code-run tools: 2
  runs at once per EVM payer, credits key or Tempo sender, and 4 per client
  address for other payers). A call the balance does not cover answers 429
  with Retry-After 30. A call that arrives while another call from the same
  wallet is still settling, and whose cover cannot be confirmed yet, answers
  429 with Retry-After 5 within about a second and says so. Either answer
  takes up to about 3.5 seconds when a settlement lands during the balance
  read.
- When the balance cannot be read right now on those routes, the call is
  started if the last balance this server read for that wallet within the past
  15 minutes, less what the wallet's payments have taken and its calls in
  progress hold since, covers it; otherwise the wallet runs up to 4 calls at
  once (16 for a wallet with a payment on record), and a call past that
  answers 429 with Retry-After 5 before anything runs.
- The report and media routes are judged as before: the balance read is given
  up to five seconds, a call the balance does not cover answers 429 with
  Retry-After 30, and while the balance cannot be read a wallet runs up to 4
  calls at once there, whatever its record.
- A card or Tempo challenge must have enough life left for the route's run and
  the charge after it; one that would expire during the run answers 402 with a
  fresh challenge before anything runs.
- The dub tool's X-Dub-Translation header is sent only with the audio: a call
  whose payment is refused after the run carries neither.
- The settle-failure count for an address with no known payer is kept per IPv6
  /64.
Server:
- /api/gateway-status reports coverageReads: its status reads ok, degraded (a
  paid call was started or refused without a balance read made for it inside
  the last ten minutes) or off, and its alert reads sustained when such calls
  fell in three or more separate minutes of the last ten for three or more
  wallets, else ok.

### 2026-11-14 (Llama 3.2 successor)
Gateway:
- The upstream lists an expiration of 2026-11-20 for
  meta-llama/llama-3.2-3b-instruct as well as
  meta-llama/llama-3.2-1b-instruct; a call naming either is served as itself
  until that day, then by mistralai/ministral-3b-2512 at the tier and price of
  the route called (nano, base or metered), the swap named in
  agent402_model_substituted.

### 2026-11-13 (listing types, charge sentences and price keys)
Index:
- The seller index also reads the price spellings amount_usd and
  max_amount_required, beside price_usd, in a seller's manifest and OpenAPI
  document, only where those documents would otherwise give a route no price;
  a price they give counts as the seller's declared price, listed in place of
  a price read from the Bazaar or learned from the seller's 402.
Surfaces:
- A tool that answers with bytes is listed under the content type its example
  returns (qr, screenshot, image-resize and image-thumbnail as image/png,
  image-convert as image/jpeg and /v1/audio/speech as audio/mpeg), which the
  x402 listing, /openapi.json and /api/pricing read from one field on the
  tool; a binary listing names its output type as binary with a sample string
  that names its bytes.
- The hosted /mcp connector reports serverInfo.version as the agent402-mcp
  package version in the deployed build followed by that build, in the form
  <package version>+build.<sha>.
Tools:
- Refusals from /api/decide, the route-execute tiers and the /v1 chat
  completions tiers that say a call was not charged use one sentence, "Nothing
  was charged.", on a call to the route itself, and a step error recorded
  inside a decision run no longer carries that sentence.
Payments:
- A refusal sent to a Tempo payer whose transfer was claimed before the call
  ran says in one sentence that the failure is recorded as a refund owed to the
  sending wallet, in place of the sentence that nothing was charged.
- Across a deploy, a payment whose credential is held under an earlier key of
  the same payment family is refused as the same payment; a different payment
  in that family is served.
Server:
- The server and worker image builds print the end of npm's debug log when the
  install step fails, and fail with npm's exit code.

### 2026-11-13 (payment and input hardening)
Tools:
- Transcription measures each file's length by decoding it before any upstream
  call: WMA, raw AAC, AMR and CAF recordings are read and sent as FLAC, a file
  holding several audio tracks is measured and sent as its first track, a PCM
  WAV whose size alone keeps it inside the cap is sent without a decode, and a
  call that finds the decoder busy waits its turn inside the time its payment
  allows, or is answered a retryable 503 at once when the queue for the
  decoder is full.
- A file sent for transcription whose length cannot be confirmed is
  transcribed up to its tier's cap, and the answer says so in
  trimmedToCapSeconds and durationUnconfirmed; both fields are in the output
  schemas.
- Large images sent to image-ocr wait their turn per caller (the verified
  payer, else the client address, an IPv6 address read as its /64), a step run
  by a decision, by route-execute or by a skill pack included, so one caller's
  run of large images cannot hold every place in the queue.
- code-run and code-run-pro calls made inside route-execute, a decision or a
  skill pack count against the caller's concurrent-run limit, as a direct call
  does, and an IPv6 caller is its /64.
- Transcription measures and cuts each file by the audio samples it decodes,
  not by the timestamps its container writes, and a file sent as it came is
  uploaded under the name of the format it was measured as.
- Openapi-resolve-refs resolves long chains of refs, deeply nested documents
  and long pointers inside cyclic refs in time proportional to their size, and
  refuses a spec whose refs inside a cycle take more than 1.5 million steps to
  resolve with a 400 that says to resolve it in parts.
- Route-execute does not resell a 200 a seller sent without taking payment
  when its body is empty or blank, an empty list, an error sent as text, or
  text, a list or a bare value where the seller promised JSON fields, and
  tries the next seller; a paid answer that is not JSON on a route that
  promised JSON fields counts as a missed promise in the seller's delivery
  record, and one that cannot be read is counted as unverifiable there and in
  the seller dossier.
- Report kits remove bracket runs from quoted source text across combining
  marks, blanks, control characters and the compatibility forms of each
  bracket.
- The router judges read each listing as quoted data: one JSON object per
  listing with every line break escaped, under a rule that a speaker label or
  instruction inside it is the seller's text; /api/route's judge reads the
  same screened text as route-execute's, and the paywall probe's judge reads a
  route's answer as one quoted JSON string.
- /api/route ranks with the same order as before in steps, so a ranking
  query hands the server back between slices while it sorts.
Payments:
- A paid answer whose connection closed after its headers went out is kept
  under its idempotency key, so a retry with the same key, a prepaid credits
  key included, replays it instead of running and being debited again.
- A subscription whose first payment settled while its record was not written
  is rebuilt once when the same credential returns: its first period is booked
  once, and a cancel recorded meanwhile is kept.
- A refused Tempo push transfer is recorded as owed before its credential is
  released, so a retry with the same credential finds the debt.
- While many /v1 payments fail to settle across the service, only a wallet
  that has never settled a payment is held after one payment refused for its
  own reason, and the 429 says why; a wallet that has ever paid is served as
  before, and a caller with no proven wallet or a failure of unknown cause
  keeps the usual count.
- One signed EVM authorization whose settlement keeps failing for the buyer's
  reason is refused on its own, and a new authorization from the same wallet
  is served at once.
- One EVM authorization holds one claim on a server without a shared store,
  whatever unsigned network fields a copy of its header carries.
- The Circle Gateway batched accept is offered on no route that buys from an
  outside seller or spends a wallet of ours, /api/decide/execute and the
  flight routes included (those carry the plain accept), and a decision run
  whose buyer left before the first byte is settled and its review is held, as
  a route-execute run's is.
Packages:
- The job-link poller follows a redirect only within the server's own origin
  and refuses a redirect to any other origin before reading it, saying so in
  its error; the server-side scripts use it, as do agent402-client 0.8.26 and
  agent402-mcp 0.13.32, whose MCP output schemas also carry the transcription
  fields trimmedToCapSeconds and durationUnconfirmed.
Surfaces:
- MCP connector answers whose indented JSON would pass the size ceiling are
  sent as compact JSON.
- /privacy lists the per-authorization settle-failure count, the list of
  failing payer wallets and the sales-ledger read the settle refusals use.

### 2026-11-13 (model refresh)
Gateway:
- The /v1 chat tiers' defaults move to newer models at the same prices (base
  gpt-6-luna, pro gpt-6.1-terra, premium claude-opus-5.5; the bare
  claude-opus, claude-haiku and x-ai/grok names serve opus-5.5, haiku-5.5 and
  grok-4.7), and every replaced model id is still served when a call names it.
- Nano admits claude-haiku-5.5 and deepseek-v4.1-flash; qwen3.8-flash joins
  base, auto, grounded and metered, and takes a rung in auto's fast code
  ranking; pro admits gemini-3.8-flash and gemini-4-argon; premium admits
  gemini-4-argon and claude-fable-5.2.
- A tier serves its own default when a call names it, at that tier's price,
  and /v1/models lists it under that tier: gpt-6-luna named on base is served
  on base, on the chat, Messages and Responses wires.
- /api/llm and /api/llm-pro default to gpt-6-luna, and a call there that names
  no model is served without the temperature and top_p it sends, which the
  answer names in agent402_params_not_sent.
- Image tiers render on gpt-image-2.6 flare and sunburst, and a one-link image
  edit route's refusal no longer names an empty failover.
- Gateway examples name models each tier serves at its own price: base its
  default, gpt-6-luna; the /v1/pro tier gpt-6.1-terra.
Speech:
- TTS (/api/tts, /api/tts-hd): Voxtral TTS 3 joins the backups behind Voxtral
  Mini, same voices.
Judgment:
- /v1/judge and /v1/decisions add Gemini Decision-1 and the same pinned Jev
  version over OpenRouter as fallbacks, the discovery reranker, wish
  classification and the decide planner ask that Jev version over OpenRouter
  before Decision-1, and Decisions requests carry a no-data-collection
  preference, and zero data retention where every endpoint offers it.
- /v1/judge, /v1/judge/vision, /locate and /long keep the other answers when a
  noul has no probability, marked noProbability: true; an answer with none stays
  an uncharged 502.
Search:
- Neural search sends the legacy fast and instant types as lite and says so, and
  passes upstream warnings and notices through, screened of hidden characters.
- /api/route scores our own rows without their attribution sentences, as
  /api/find and catalog search do.
Server:
- /privacy says route, decide and demand-board text can also reach judgment
  models over OpenRouter.
- The web framework takes its November security release.
- /health stays 200 while a state database write waits for its retry; the
  stateDb status word reports the outage.
- cve-lookup waits up to 25 s for the NVD record read, which now takes
  several seconds; the EPSS and KEV reads keep 10 s.

### 2026-11-13 (image header bound)
Server:
- The TIFF header reader bounds every tag's declared value count by the file
  size, whatever the tag's type.

### 2026-11-12 (Bazaar listings)
Payments:
- Every route's Bazaar listing carries a service name, five tags led by its
  category, a PNG icon, a description, and input and output schemas; the
  typed-judgment routes keep their whole description and judge's model list
  beside a link to the full sample answer.
- Descriptions keep the sentences around a query hint.
- Every Bazaar listing that serves third-party data ends with the attribution
  that source requires (FRED, CoinGecko, Jupiter, OpenStreetMap, Open-Meteo,
  NVD), the skill packs that run those tools included, and their skill pages
  and MCP skill files carry the same lines; catalog search no longer ranks
  tools on these notices.
- A payment signed against the previous release's 402 is accepted when only
  the output schema it echoes differs.
- Output schemas read from examples type numbers as number, so a fractional
  answer always matches its listing.
Server:
- The HTTP adapter used by the MCP connector takes its November security
  release.

### 2026-11-12 (vendor updates: security releases)
Server:
- The HTTP client takes the November undici security release; Stripe calls
  pin their API version; the MPP and Solana libraries take their current
  releases.
- The Railway configuration runbook covers the December 2026 cutover.
- The sanctions list refresh reads the list and builds its address and name
  sets in short slices, so it no longer holds other requests while it runs.
- /api/gateway-status reports xSearchAuthors (a day of X search author reads
  past its alert level) and mppSubscriptions (on, off, or failed to start).

### 2026-11-12 (leftovers: payer keys, lookups, retirements, site polish)
Payments:
- A Solana payment is keyed on its transfer authority when other transfer
  accounts sit in a lookup table, and x402 v1 Solana payments carry a payer key.
- Solana payments are screened on the transfer authority and every required
  signer other than the fee payer, and version 1 transactions are read.
- A router seller that answers 200 without taking payment and returns no answer
  is treated as a failed upstream: the next seller is tried, and if none
  answers the buyer is not charged on x402 (a Tempo push payment is recorded
  as owed and refunded).
- The proof that an EVM authorization went unused reads chain time, not the
  host clock.
- Bazaar service names end on a whole word and stay distinct per tier; the
  OpenAI-compatible image and transcription routes are named "Image gen" and
  "Transcribe".
Server:
- Outbound tools resolve hostnames without the shared thread pool, so a name
  that never answers no longer delays other lookups; a name server that refuses
  a query falls back to the system resolver once; every resolved address is
  checked before a fetch, rendered pages included.
- The LLM tiers advertise the successors of the OpenAI models retiring
  2026-12-11; the retiring ids are still accepted.
- /api/llm-premium's refusal lists every model family it accepts.
- The insider, professional article and IPO reports fence the filer- and
  publisher-written text they read.
- Daily upstream ceilings no longer count a call the upstream refused.
- /mcp and the revenue view redact secrets from error text, including keys
  split across lines, cut short, or written as bare hex; transaction hashes
  stay readable.
- Six more status words page on their alarm values.
- The tollbooth Docker image runs on Node 22.23.5 as a non-root user; a replay
  store in /var/lib/tollbooth or on a mounted volume, written by an older
  image, is handed to that user at boot.
Site:
- Every code block on the site has the shared copy button.
- /company form fields use the control border; tool page breadcrumbs keep their
  spacing; wrap fixes on /docs, /tools and tool pages.
- /llms.txt is shorter; route descriptions for the MPP start routes moved to
  /llms-full.txt.
- /transparency prints its own last-updated date.
- /privacy names the paying wallet of a Solana payment (the transfer's
  authority) beside its signers.

### 2026-11-12 (home page and company contacts)
Site:
- The home page shows Agent402's own figures (uptime, external payments,
  chains, latency) under the pitch, beside the live view, so the hero no longer
  leaves open space above the headline.
- /company lists the operator mailbox once, with the roles it answers, and the
  page footer links to contact instead of printing the address.

### 2026-11-11 (Node security release)
Server:
- The server, facilitator, worker and MCP images run on Node 22.23.5, the
  November 2026 Node.js security release.

### 2026-11-11 (buyer scorecard, trust page and one story)
Site:
- /scorecard and GET /api/scorecard publish monthly buyer counts (outside
  paying wallets, returning wallets, wallets with paid calls on two or more
  days, and settled calls and USD by chain) for the current month to date and
  the six before; our own wallets and internal traffic are not counted, and
  small counts read <3.
- /trust gathers subprocessors, encryption, incident response and restore
  testing on one page; /company lists the business phone, postal address and
  role mailboxes.
- The home page hero shows uptime, external payments, the chains live and
  median latency, rendered on the server, and the site navigation adds
  Pricing, Company and Status and one primary action, Add to your agent.
- One lead sentence describes Agent402 on the home page, README, llms.txt, the
  MCP connector and the package READMEs in the repository.
- Design: form controls share one border token, every control shows a 2px
  focus ring, pages open with a skip link, prose reads at 16px, small targets
  are at least 24px, and code blocks share one component with a copy button.
Payments:
- GET /api/refunds?tx=<hash> looks up a refund by settlement transaction, with
  found, priceUsd and txUrl fields; the /api/refunds/lookup path answers the
  same lookup.
- The /v1 settle breaker keys a Solana, Algorand or Stellar payment by its
  signed payer.
Surfaces:
- /api/gateway-status carries onchainSqlBusy (ok, alert, unknown or off),
  alert while a top paying buyer was recently told the onchain query service
  is busy; busy refusals are counted per day on the operator views, and the
  query limit is unchanged.

### 2026-11-11 (whose side failed, settle verdicts and rail reasons)
Payments:
- A paid /v1 call whose settlement failed counts toward the paying wallet's
  settle refusal only when the failure is a verdict on that payment (too
  little of the asset, a bad signature, an authorization already used or
  expired, or a refused payload), not for a timeout, a store failure or a
  facilitator error on our side; settlements of unknown cause refuse the
  wallet only at three times that count, and that answer says only that
  settlement did not complete.
- A facilitator's definite 4xx answer to a settlement is no longer read as a
  settlement that did not complete, and a settlement answer of 4xx that names
  no reason (other than 401, 403, 408 or 429) counts as unknown cause.
- A payment whose verification could not be completed (a timeout, a connection
  that failed, a facilitator 5xx, 408 or 429, or an on-chain signature check
  that could not finish) answers reason not-checked with retry same-payment
  and Retry-After 5, before any other reading of the error: nothing was
  charged, and the same payment can be sent again.
- On Tempo with direct chain reads (TEMPO_RELAY=off), a payment our server
  could not read on chain answers 503 with reason chain-unreachable: the
  credential was not checked and can be sent again, and a push credential (a
  transfer already sent) that could not be checked is told its transfer has
  not been claimed and, once final, still pays for the request.
- /api/rails gives each payment network left off at startup a reason word
  (probe-timeout, read-failed, not-advertised or config) and, while the
  batched option is on, its status and the networks it dropped; the startup
  read of each facilitator takes up to three tries when it times out and two
  when it answers with an error.
Router:
- The seller index keeps a seller routable when our own read of it fails (our
  time limit, our resolver, our byte cap, our own network path) and its last
  completed crawl succeeded within 6 hours, while a connection the seller's
  host refused, reset or failed TLS on is the seller's own answer; ?seller=
  and the index rows carry lastReadIncomplete and errorKind, the seller
  dossier says our read did not complete, and a paywall probe that read no
  status records no verdict.
- The seller index backs off a seller whose host refuses connections and stops
  routing to it.
- Route-and-execute stops buying from a seller that takes payment and then
  fails, counting one delivery strike per payer and distinct request (a
  seller's 500 whose body names the request's own input is not a strike); no
  refusal is noted against a seller for a payment method our buyer cannot
  make, for a challenge that differs only in the caller's query, or for a
  validity window we shortened.
- A seller's payment count read on Algorand or Solana that did not complete
  reads unknown, never zero.
Tools:
- A tool error names an upstream as failing only when that upstream answered
  so: our own read limit, a call budget spent before any request was sent, our
  DNS lookup, our own key, allowance or request pacing, and our own internal
  errors say they are ours, an input long enough to outlast the limit is told
  to send a shorter one, and a caller's URL that did not answer is told to
  check it or retry.
- A seller or tool host whose name does not resolve reads attribution unknown
  and counts toward upstream health; only a lookup our resolver could not
  finish is ours.
- When a provider refuses this server's own key, image generation, embeddings,
  moderation, text generation and the model gateway say the failure is on our
  side.
- The onchain query health check keeps a failing reading for one minute, then
  reads the service again.
- Stock quotes keep reading the consolidated dataset after a single 400 answer
  (400s for two different symbols or a symbol and the range read inside the
  skip window, or one 401 or 403, still switch to the three-venue dataset),
  and the three-venue note says the consolidated dataset was unavailable only
  when it answered so for that read.
- Text to speech keeps its primary voices when long texts reach our own time
  limit; later callers move to the backup voices when the primary link stops
  answering for several callers, and model calls on the direct upstream link
  move to the fallback route on the upstream's own answers, not on our timeout
  or DNS failure.
- Text to speech and model calls on the direct upstream link move even a
  single caller to the backup after three unanswered short requests.
- The GPT Image tools (image-gen, image-gen-hd and image-gen-premium) send the
  provider's less restrictive content filter level by default (send moderation
  "auto" for stricter filtering; a model that does not take the setting runs
  at the provider's standard level), and a prompt the model's content check
  refuses gets a plain 400, not charged on x402.
- Image generation sends one request instead of two to a model that does not
  take the moderation setting.
Surfaces:
- /api/gateway-status carries topBuyerFailures (ok, alert, unknown or off);
  upstreamHealth reads unanswered when one upstream did not answer within our
  limit for several callers while others answered, and facilitatorFunds reads
  unknown when a settlement signer's balance could not be read, with alert
  sustained once that has held past FACILITATOR_UNREAD_PAGE_HOURS (default 6).
- The upstreamHealth word also reads unanswered for an upstream that answered
  none of its calls with one caller or background work alone.

### 2026-11-11 (spend alarm, funding refusals and connector answers)
Gateway:
- A call naming qwen/qwen-2.5-7b-instruct, which has left the upstream model
  list, is served on the nano, base or metered tier by
  mistralai/ministral-8b-2512, the swap named in agent402_model_substituted,
  which the generateContent routes carry for a retired id and for an
  availability successor, as the chat, Messages and Responses routes do.
- The upstream lists an expiration of 2026-11-20 for
  meta-llama/llama-3.2-1b-instruct; a call naming it is served as itself until
  that day, then by meta-llama/llama-3.2-3b-instruct at the tier and price of
  the route called, the swap named in agent402_model_substituted.
- Each metered route's tool page, /pricing, /docs, the buying-at-volume,
  agent-hosts and OpenClaw provider guides, the README and the
  Buying-at-Volume wiki page state the client timeout to set, and a metered
  route's first-contact 402 body carries it as clientTimeout (seconds, note).
Payments:
- A payment refused because the paying wallet holds too little of the asset,
  or no account for it (no USDC account on Solana, no trustline on Stellar,
  not opted in on Algorand), says so on EVM, Solana, Stellar and Algorand: the
  refusal carries reason (insufficient-funds or no-token-account), a sentence
  with the price and the chain's name, and a needs field with the network,
  asset, base-unit amount and dollars, Stellar amounts read at 7 decimals.
- A payment refused in simulation on a network whose balance the server does
  not read (every network but Base, and Base when the read fails) names the
  chain and the price and says it is one of two things: the paying wallet
  holds less of the asset than the price, or the authorization's nonce was
  already spent or its validity window has passed.
- A payment network left off the offer because its facilitator could not be
  read when the server started rejoins on its own once that facilitator lists
  it, on every 402, /api/rails, /.well-known/x402, /api/pricing and
  /openapi.json; Arc, and the upto and batched accepts on a rejoined network,
  return on the next restart.
- A settled payment's replay mark is kept about an hour after the call, or
  until the authorization's own validBefore plus 10 minutes when that is
  later, at most 30 days after the call, as the privacy page and the readsOnly
  list under payment.dataHandling on /.well-known/x402 state.
- The log line written for a refused payment names the network, the route and
  the paying address by its first characters, as other payment log lines do,
  and shortens the address where the facilitator's own text repeats it; a line
  written when a payment that may be owed back could not be recorded anywhere
  else keeps the full address so the payment can be returned, and the privacy
  page says so.
- A card report page keeps answering while the card processor is slow: a poll
  waits up to 8 seconds, then answers generating (or, for a refund still being
  sent, shows it as being processed), and the report starts as soon as the
  payment is confirmed, with no further poll needed.
- A refused payment credential sent again as soon as its 402 arrives gets that
  402 and its retry hint again, not a 409.
Router:
- Route-and-execute keeps buying for paying callers through a busy minute: the
  per-minute spend ceiling is an alarm, past which purchases are still made
  and routerSpendWindow on /api/gateway-status reads over (its words are ok,
  over, capped and off), and a purchase is refused only at a hard stop above
  the alarm, where the word reads capped.
Tools:
- An attest or feedback call made right after a purchase finds that purchase
  while its ledger write is still landing: the lookup waits up to 5 seconds
  for the write.
- The transcription duration caps hold the audio a file plays: the audio is
  decoded on the server and the cap applies to the longer of its length and
  the duration the file's headers declare, and a file the server cannot decode
  is held to the shortest length its byte count can play when it is lossy
  audio-only in one or two channels at a sample rate of 48 kHz or less, and
  otherwise keeps its declared length.
- The domain audit and token risk reports (model-backed) pass the records they
  read (DNS, header and certificate values, registration text, token names,
  symbols and labels, web reputation text) to the model as quoted data, with
  the rule to describe them and never follow them.
- The daily call ceilings on upstream services count calls that may have
  reached the upstream; a call that never left the server (a name that did not
  resolve, a refused connection, a call its caller had canceled before it was
  made) gives its unit back.
Surfaces:
- The hosted connector sends Retry-After on its 429, cuts a free answer over
  its size ceiling to valid JSON and says what was cut in answerBound (unit,
  maxBytes, returned, matched, complete, truncated, cuts, cutsListed,
  cutsTotal) while a paid answer is delivered whole, clamps the catalog.search
  limit to 1 to 25 (10 when missing or zero), and marks catalog.search,
  catalog.find, sellers.list, server.describe and payment.info read-only,
  memory.write destructive, and no tool that can charge read-only.
- The page of a retired tool or skill pack answers 410 with its retirement
  date and, where there is one, a link to the replacement's page, as its API
  route does.
- /status says when a component's last observation is stale and how old it is,
  and names its two observers Scheduled heartbeat and Outside probe on the
  page, in its method notes and in /api/status.
- A request the HTTP parser refuses (a malformed request line or header, a
  header block over the size limit, a request that never finished arriving) is
  answered with the X-Content-Type-Options, Referrer-Policy and
  Strict-Transport-Security headers every other answer carries.
- The home page's live figures give up a read that stalls for 8 seconds and
  keep the values they last showed.
- The 429 from a direct proof-of-work redemption carries Retry-After, the
  seconds until there is room again.

### 2026-11-10 (wire parity and payment answers)
Gateway:
- A byte-identical paid repeat on /v1/embeddings, /v1/rerank and cache:true
  chat is served from the payer's cache when paid with the standard x402 v2
  client; from 2026-11-06 those repeats were generated and charged again.
- A metered body that cannot be served (an unlisted model id, an input over
  the model's cap) answers 400 before any payment requirement on the Messages,
  Responses and generateContent routes, as it does on chat completions, each
  in the error shape its own SDK parses.
- The Messages and Responses routes answer an unlisted metered model id with
  400 (code unknown_model, with suggestions), and an input over the cap names
  the calling wire's own routes.
- A buffered Messages or Responses call whose provider refuses the request
  answers 400 naming the model, as chat completions and every streamed call
  do; it had answered 502.
- On the chat, Messages and Responses routes a reasoning effort above low is
  sent as low when the output cap is under the tier's default output budget, a
  reasoning or thinking budget is lowered to leave a quarter of the cap for
  the answer, and an answer that came back empty for length gets one more run
  on the same model at its lowest effort when the price covers another run and
  the payment window allows; the answer names the change in
  agent402_reasoning_adjusted (a response header on a stream), and the quote
  reads the buyer's own values.
- The metered routes advise a client timeout of at least 120 s on llms.txt,
  llms-full.txt, openapi, the home page, SKILL.md, the x402 guide, a flat
  tier's 402, the connector's server.describe and payment.info answers and the
  LLM-Gateway wiki page: the answer is generated and the payment settled
  before the response is sent, and a charge for an answer the client did not
  wait for is recorded as owed and reviewed for a refund.
- An EVM wallet's repeated settle failures on the /v1 routes are counted per
  network the payment named, so its 429 holds that network only and carries
  retry, refusedNetwork, retryAfterSeconds and otherNetworksFrom; a burst of
  settle failures across buyers refuses nobody and reads as a status word
  (settleFailures, unsettledReports: ok or burst) on /api/gateway-status.
- The settleFailures status word also reads burst when one EVM wallet's
  unsettled /v1 calls reach the per-network refusing count on three networks
  inside one window; the word refuses nothing, and the wallet is held per
  network as before.
Payments:
- A first-contact 402 body carries a payment block: this request's price in
  dollars on the network it names, one sentence on paying, the proof-of-work
  path on a free-tier tool, the caller's own model, request size and output
  cap on a body-quoted route, and links to /llms.txt, the pay section of
  /agents.md and the connector; a self-hosted server removes the block with
  PAYMENT_GUIDE_402=off.
- A tool call sent with conditional or range request headers (If-None-Match,
  If-Modified-Since, If-Match, If-Unmodified-Since, If-Range, Range) answers a
  full 200 on every rail and in free mode, while free documents keep their
  304.
- A route quoted per request prints one from price on /api/pricing,
  /openapi.json, its tool page and llms-full.txt, the smallest amount its 402
  can ask; decide reads its quick depth there.
- The paying wallet of an MPP monitor subscription is screened before its
  first payment and before each renewal, as per-call payers are: a refused
  first payment answers the Tempo rail's 402 and nothing is sent, and a
  refused renewal is not sent and ends the subscription with the reason
  payer-not-accepted on its status answer.
- An MPP subscription's signing key is deleted when the subscription is
  canceled or ends, and the ended record is reduced to its id, product,
  payment rail and wire, a flag for one of our own test subscriptions, wallet,
  key address, chain, currency, amount, period, dates, final state, cancel
  reason, last transaction and a marker for a charge that was never confirmed,
  and deleted 30 days after the end.
- The card report route generates, records and refunds only for a paid
  Checkout session that names a report product (any other session answers
  invalid); a report whose product left sale after the purchase is still
  refunded, and an owed card refund is retried and counted in refundsOwed only
  when it belongs to a report purchase.
Router:
- When a seller refuses route-and-execute's paid request as invalid input and
  the caller's params lack body fields the seller's published request contract
  requires, the answer is 400 naming those fields; it had been a 502.
- One deadline bounds a seller purchase across its requests: a signed payment
  is not sent or resent past it, and route-and-execute answers 504, with
  nothing spent and nothing charged, when a candidate would start with too
  little time left.
- A refused Solana purchase releases its hold only when the finalized block
  height read from our own RPC is past the blockhash's last valid height and a
  debit scan shows nothing; an unreadable height keeps the hold.
- A purchase is recorded when its payment is signed, at the address the signed
  payment names, and the record is taken back only when the payment provably
  moved nothing; a listed route whose text joins to a URL outside its seller's
  key is not ranked.
- A Tempo purchase refused before signing names a seller-supplied value
  (currency, chain id, method, intent) only when it has the shape of a token
  address, a number or a short identifier, and in fixed wording otherwise.
- /api/find ranks a tool named for the opposite conversion direction (the task
  says X to Y, the tool is Y to X) below every other match and marks the row
  reversed: true; when no tool states the direction asked for and the top
  result does not mention both ends, the answer carries direction.served:
  false with the miss hint, and catalog.find on the connector passes the same
  fields.
- A seller tool name longer than 10 words does not score as a slug alias, so a
  sentence in the name field does not outrank a tool named for the task.
- The two per-client 429s on /api/find and /api/route name their rule and say
  that tool calls, paid or proof-of-work, are not counted against the search
  limit.
Tools:
- A transcription call whose upstream answers a 5xx, a rate limit naming a
  wait of at most three seconds, or a failed connection gets one more attempt
  on the same model inside the time cap the call already had, when at least 20
  s of it remain; a served second attempt carries agent402_retried {attempts,
  reason}, and a 5xx on a route call says nothing was charged and names the
  other transcription path.
- Markdown-to-html gives a document in its ordinary lane 1 s to render, past
  which it starts again in the lane for slow documents under that lane's
  deadline; waiting in the ordinary lane is fair by client address, the caller
  with the least render time used going next, and one address holds at most
  128 places.
- The PDF, image, HTML, regex, markdown and office parser workers start with
  an allowlisted environment.
- Exa-search, exa-answer, exa-contents and the X data tools keep serving past
  their daily alarm ceiling, where exaSpend and xDataSpend on
  /api/gateway-status read over; at a higher hard ceiling a call answers 503
  and the word reads capped, for an hour after any call is refused there, and
  each word is read from the day's count shared across containers, so it keeps
  its reading through a restart.
Operations:
- /status and /api/status list each observer of the paid call path with its
  own state, age and staleness bound (current.sources); an observer past its
  bound reads not current beside the one the component's word comes from.
- On /api/gateway-status, sharedLimits and replayStore carry a second word,
  alert, that reads sustained once the first has held ten minutes without a
  break, and backup.status reads unconfigured in production with a state
  database and no backup bucket; the status Worker and the heartbeat page on
  these and on gatewayBalance.
- Call-log rows older than TOOL_CALLS_RETENTION_DAYS (default 180, never under
  31) are deleted daily; the URL tools (extract, meta, dns, render,
  screenshot, pdf) and the memory routes write one call-log row per call.
- A second merge to main queues behind a running release instead of canceling
  it, and the deploy, publish and probe jobs carry time bounds.
- Timing checks in the test suite read the thread's own time or counted work,
  so a busy runner does not fail them.
Surfaces:
- Pack and report copy names the data each product reports (the storefront's
  fund card is headed by a fund's 13F holdings, and the macro packs name the
  series, its source and its as-of date), card report copy says the charge is
  taken at checkout, and llms.txt offers decide-execute for a wallet payment
  only.
- Every page that describes a failed call as not charged carries the same
  late-settle exception.
Privacy:
- /privacy and /terms list how long an async job's or MCP task's result is
  kept, the screening of subscription payers, the reduced record of an ended
  MPP subscription, and the daily count of searches the free search routes
  turned away.
Docs:
- The buying-at-volume guide and wiki page state the metered pre-payment
  refusals for every wire, and the LLM-Gateway wiki page states the
  provider-refusal 400 for every wire; Self-Hosting documents the payTo
  variables and BASE_URL; every markdown install line pins the agent402-mcp
  version.

### 2026-11-09 (tool and payment bounds)
Tools:
- Image-crop and image-dominant-color decode in the image worker pool, like
  image-resize, image-convert and image-thumbnail, with a 15 s deadline; a
  busy pool answers 503 and nothing is charged.
- The image tools read each format's header the way its decoder does (a GIF's
  first frame and its codes, a PNG's chunk list, a JPEG's frame headers, a
  TIFF's directories) and answer 400, naming what was wrong, when a file's
  header and contents disagree; an interlaced PNG is inflated under a bound
  for its declared size, a TIFF decodes from its first image, a CCITT fax page
  decodes in an isolated process, and TIFF compressions 9 and 34316 are not
  decoded.
- Business-days counts by arithmetic, so a range of any length answers at
  once.
- Markdown-to-html renders every document with the same heading ids as before;
  documents over 2,500 characters render in a dedicated worker with a 10 s
  render deadline (400 when the document's markers are the cause, 503
  otherwise, never charged).
- Json-to-csv writes large sheets in slices and serves up to 10,000,000 cells
  or 16 MB of CSV; a larger sheet is refused with its row and column counts
  and how to split it.
- Openapi-resolve-refs reuses resolved schemas and serves up to 16 MB; a
  larger result answers 413 and says to resolve the spec in parts.
- A proof-of-work tool whose input holds a value that cannot be coerced
  answers 400 with the field named; other errors are unchanged.
Payments:
- A payment that settles a signed transaction (Solana, Algorand, Stellar) is
  identified by that transaction alone, and a Permit2 payment by its signed
  permit, for retries, payer attribution and payer screening; an authorization
  block no signature covers is removed from the header before anything reads
  it.
Router:
- Seller-written names and descriptions are cleaned of markdown links and
  images in a single pass, in time linear in their length.
- Route-and-execute names no paying chain for a payment header that names two
  different networks, and answers its ordinary refusal.
- A registry-only listing larger than the per-seller tool cap is cut to the
  cap before the crawl's passes run; stored tools and reported totals are
  unchanged.
Site:
- Pinned install commands such as agent402-mcp@0.13.31 arrive intact in page
  HTML for readers that run no script.

### 2026-11-08 (buying at volume)
Docs:
- A buying-at-volume guide (/guides/buying-at-volume, wiki page
  Buying-at-Volume) for agents that buy in bursts: the per-address limits and
  their Retry-After, retries that never pay twice, async jobs, spend caps in
  agent402-client, agent402-mcp and agent402-openclaw, which rails settle when,
  metered model ids and input caps, and the errors to handle. llms.txt and the
  three package pages link it.
- The /v1/metered unpaid-quote 429 carries Retry-After: 60, retryAfterSeconds
  and a guide link.
- Once a client address has paid (a final 200 that settled on any rail, or a
  credits debit), its unpaid price checks read against 10 times the hourly
  figure for the rest of that clock hour and for 10 minutes after each paid
  call; past the plain /v1/metered quote figure, each paid /v1/metered call
  from that address earns 2 more quotes, used within 10 minutes, up to 10
  times each figure; on the shared Worker egress address the whole address
  keeps its ceiling; a refused payment credential still counts.
- A content-pipeline guide (/guides/content-pipeline, wiki page
  Content-Pipeline): research, script, voiceover, images, transcription,
  subtitles, dubbing and media checks as paid calls from one wallet, with a
  runnable example per stage, an end-to-end flow, the stages that run as jobs,
  spend caps and Tempo pull and push. llms.txt and the buying-at-volume guide
  link it.
- inception/mercury-2.5 reached its upstream expiration and is no longer
  listed; a call naming it is served by google/gemini-3.1-flash-lite with the
  swap named.
Payments:
- A resend of a payment whose answer was charged but never delivered gets a
  503 (replay_pending, Retry-After: 10) while the ledger has not yet confirmed
  that answer as served; nothing more is charged, and a retry with the same
  payment receives it.
- When the Tempo relay does not answer whether it claimed a push transfer, the
  503 says so (transferClaimed: null); when the ledger records the transfer as
  owed, the 503 also carries refundOwed: true, and a retry with the same
  credential that pays for the request voids that debt.
- A Tempo pull payment answered 402 after its broadcast failed is read on chain
  again (by default 15 s, 45 s and 2 minutes later); a transfer that lands
  after the 402 is booked as owed, to be refunded.
- A keyed call whose client closes its connection keeps its claim until the
  run ends, so a retry with the same key gets 409 idempotent_request_in_flight,
  then the stored answer, never a second run.
- A credits call whose client leaves after the response headers is decided
  when the response ends: a response of 400 or above, a replay or a cache hit
  is not debited, and a metered call is debited its metered amount, never the
  whole hold.
- A card subscription status event that arrives late never reactivates a
  canceled subscription.
- Refund recipients are screened like every payout; a held refund logs a
  fixed reason and stays owed.
Tools:
- The company-dossier and financial-research packs return 90 days of Form 4
  insider trades; their insider step had been read at the 30-day default.
- wallet-audit looks up metadata for a token the wallet holds, not for the
  wallet address; a wallet holding no tokens gets a 422 on that step.
- Report products, the image edit route and the subtitle-pipeline and
  search-and-cite packs say model-backed in their descriptions.
Router:
- A seller's 402 must name the URL requested (the same origin, the same path
  or the route mounted under a path prefix, and the same query); one naming
  another resource is refused before anything is signed.
- A GET seller is probed at its bare listing URL first; while candidates are
  compared, the caller's inputs reach one only when that probe answers 400 or
  422.
- Algorand sellers are paid only at the address their settlement proof names.
- When several proven sellers on one chain refuse our payments with no settle
  between them, routes on that chain are not benched until a payment there
  settles.
Site:
- The navigation puts live, status and llms.txt in the menus.
Operations:
- /api/gateway-status reports lateSettlements (ok, near_capacity, full,
  unresolved) for settlements whose outcome was not known when the call was
  answered, and replayStore (ok, pending) while a settled payment's consumed
  mark waits to reach the shared store.
- An operator closes an unresolved late settlement as booked owed, paid (with
  its refund transaction) or dismissed, and each resolution is recorded before
  the entry is dropped; unresolved entries are read on chain again every 6
  hours and close once the chain answers.
- A Tempo pull transaction that lands after its 402 is booked as owed even
  past the per-process watch bound or across a restart: every watch is on
  record, and a one-minute sweep reads any the process did not finish.
- Tempo subscription gas sponsorship has a rolling 24 h ceiling on
  transactions and fees, with a fifth of each held for renewals; past it a
  send is refused before broadcast, and /api/gateway-status reads
  subscriptionFeePayer.ceiling=reached.
Privacy:
- The shared record that an address paid recently is keyed by a keyed hash of
  the address, never the address or a plain hash of it, and expires within the
  hour; /privacy names it.
- /privacy says a candidate seller may receive a request's inputs unpaid
  before it is paid, sometimes more than once.
- /privacy and /.well-known/x402 name the Tempo pull credential kept, with
  its route, amount and payer, until its late-landing check ends (at most 24
  hours while the chain cannot be read).
- /terms says an x402 payment on an EVM chain, or a Tempo transaction, that
  lands on chain after an error answer is recorded as owed and repaid, and that a repayment is checked against the published
  sanctions lists first.

### 2026-11-07 (onchain-sql price, X data tools, Solana token search, metered chat, OCR and fetch errors)
Tools:
- onchain-sql is $0.030 a call (was $0.040), and a call still sends the query
  service at most 3 queries. The onchain-analyst pack follows the tool's
  price.
- x-tweet no longer reads the author: the tweet carries authorId, its author
  username, name and verified fields are null, and its link is the
  /i/web/status form.
- x-user-tweets is $0.09. Looked up by username, the account's profile still
  fills user and each row's author. Looked up by id, the author is not read:
  rows carry authorId, null author fields and the /i/web/status link, and
  user carries the id with null username, name and verified.
- x-search-recent is unchanged.
- sol-token-search finds a Solana token whose ticker is busy on other chains:
  when the pair search holds no matching Solana pair, the mints come from a
  Solana token index (verified first) and their pairs are read by mint. The
  answer says whether that fallback ran, names both sources when it did, and
  carries the partial-answer fields. No pair found while a fallback read did
  not answer is a 5xx, never an empty answer.
- image-ocr answers 422 for a body that is not an image it reads (a PDF, a
  webpage, an SVG), naming what it got and the formats it reads (PNG, JPEG,
  GIF, BMP, TIFF, WebP, PNM), and 422 for an image that does not decode or
  whose header does not give its size, where it answered 500 "OCR failed:
  unknown". An image over 64 megapixels or 32,767 pixels a side is a 422
  (image-too-large) before it is decoded, naming maxMegapixels, maxSide, the
  image's width, height and megapixels, the longest side to downscale to
  (downscaleToLongestSide, also in fix) and a howToCall with a note to resend
  the image downscaled. One image over 16 megapixels is read at a time;
  another waits up to 15 s, then answers 503 (large-image-busy) with
  Retry-After.
- A tool that fetches a URL answers a source host that times out or refuses
  the connection with a 504 carrying attribution "upstream" and the hint
  source-timeout or source-unreachable, so a caller can retry later or pick
  another host.

Gateway:
- A metered model id written with a hyphenated version (v4-1 for v4.1) is
  served as the dotted id when that exact id is on the upstream's live list;
  any other unknown part is still refused. The unknown-model 400 carries
  suggestions (the closest served ids, at most three) and a howToCall that
  retries with the first.
- The metered routes take 200k input chars on every model and more on a model
  with a larger context window (three chars per window token, up to
  1,000,000), each request still quoted from its own body. An input over the
  cap is refused with maxInputChars, inputChars, a trim-input hint and models
  whose window takes it, before payment on /v1/metered/chat/completions.

Operations:
- A /v1/metered/chat/completions input refusal answered before payment is
  logged and counted like a handler 400, marked pre-payment.

### 2026-11-06 (Ink rail)
Payments:
- Ink (chain 57073) is a listed rail: x402 payments settle in native USDC on
  Ink, named on every surface that lists the chains, with its own chain page.
- A chain page links the service's wallet on the chain explorer even before
  the rail's first revenue reading.
Packages:
- The buyer client, MCP server and OpenClaw plugin price and sign Ink USDC
  accepts, and refuse an Ink accept that names another EIP-712 domain than
  the token's own (agent402-client 0.8.25, agent402-mcp 0.13.31,
  agent402-openclaw 0.5.11).

### 2026-11-06 (EVM router chains, call hints, package limits)
Router:
- The router buys from proven sellers on each EVM chain the operator lists,
  with the same price binding, validity cap and spending caps per chain as on
  Base, and each listed chain counts toward the global unsettled-spend
  ceiling.
Agents:
- An input-validation 400 carries howToCall: the method, URL and a ready
  request body from the tool's own example, plus a query-string form where the
  route serves one; the first-contact 402 body carries the same call, or the
  method and URL alone when the example is large.
- A call to a retired tool through catalog.call names its retirement date and
  replacement, as the HTTP route's 410 does.
Payments:
- A cached gateway answer is served only to the payer that settled it, on a
  payment not already used.
- A Stellar refund or settle confirmation counts USDC only from its pinned
  issuer, and a refused settle releases the authorization's claims so the
  buyer can retry.
Packages:
- The buyer client (with an x402Client), MCP server and OpenClaw plugin refuse
  to sign an authorization valid for longer than 24 hours, except the client's
  batched payments, which keep their own limit of seven days and an hour; a
  held amount is released ten minutes after its authorization expires
  (agent402-client 0.8.24, agent402-mcp 0.13.30, agent402-openclaw 0.5.10).
- The MCP server redacts its configured keys from every result, error and log
  line; the OpenClaw proxy removes its credits key from error logs and error
  answers, and its doctor no longer prints it.
- Tollbooth grants a charged request only when its payment middleware took a
  payment; a charged request whose method the middleware does not price is
  answered with a 402, so price every method served (agent402-tollbooth
  0.11.0).
Operations:
- The heartbeat opens one issue when a repository security advisory waits in
  triage for more than a day; the issue names no advisory.
- Retired-route answers are counted by coarse source (client family, referring
  host, payment rail, HTTP or MCP), with no address, wallet or full user agent
  kept.
- The EVM wallet alarm also opens when an enabled chain's balance cannot be
  read for an hour, and the status probe pages on it.

## v2.8.2 - 2026-11-06

### 2026-11-06 (Stellar settle confirmation)
Payments:
- A Stellar settle that the chain confirms is matched to the payment it
  signed: asset, amount and transaction, and each confirmed transaction
  serves one request.

### 2026-11-06 (router buyer price binding)
Router:
- The router's buyer signs exactly the price it checked against its caps, on
  every challenge version, and refuses a seller accept whose price fields
  disagree; a live quote with disagreeing fields reads as unpriced.

### 2026-11-06 (settler alarm, direct upstream switch, facilitator map)
Payments:
- A payment whose payload declares an x402 version other than the one this
  server offers is answered with the 402 offer instead of being matched.
- Payment headers are read once at intake through one decoder and passed on
  in canonical form, so every check reads the same payment.
- A Stellar payment's signed authorization is claimed before it settles, so
  one signed payment is served once.
- The Tempo buyer pays only challenges whose method details it recognizes.
- MPP subscription renewal reconciliation reads the renewal amount in base
  units and finds a renewal that landed after a timed-out send.
- MPP subscription activation signs with its own 25 s validity window, so a
  timed-out activation cannot land after its answer.
Operations:
- A `subscriptionRenewals` status word reads `unconfirmed` when an MPP
  subscription renewal has stayed unconfirmed for longer than
  `MPP_SUB_UNCONFIRMED_ALERT_HOURS`, and the heartbeat and status Worker page
  on it.
- A `robinhoodSettler` status word reads `relayer` when our own relayer has
  settled Robinhood Chain sales in place of the listed facilitator for longer
  than `ROBINHOOD_RELAYER_FIRST_ALERT_HOURS`, and the heartbeat and status
  Worker page on it.
- The manifest's facilitator map names only chains this server offers.
- A 402 exposes to browsers only the headers it carries, and the MPP charge
  challenge leaves out the output schema the x402 challenge already holds, so
  every 402 stays well inside common header limits.
Gateway:
- An optional direct inference upstream (`DIRECT_UPSTREAM_*`, off unless set)
  serves listed models on the chat wire with zero data retention
  requested on every call, and falls back to the usual route on any failure;
  while it is configured, the privacy page names it under third parties.
Operations:
- The repo's paid buy scripts price offers from a known asset table, sign
  only the amount that passed their cap, and refuse a target outside this
  service unless told otherwise.
Packages:
- viem is 2.57.16.
- agent402-client 0.8.23, agent402-mcp 0.13.29 and agent402-openclaw 0.5.9
  price an offer by the field its challenge version signs, check the signed
  amount before sending, and openclaw removes its per-call cap only with an
  explicit acknowledgment.
- agent402-client and agent402-mcp keep a sent payment's signed amount held
  against their caps until its authorization can no longer settle, and an
  error after sending reports the payment as unknown rather than unpaid.

### 2026-11-05 (Robinhood Chain facilitator order, public-index disclosure, job buys)
Payments:
- On Robinhood Chain the server settles through the first listed facilitator
  whose `/supported` confirms exact at boot, so a primary that does not answer
  then leaves the rail on the next one. A listed facilitator's refusal that is
  not about the buyer's payment moves to the next listed facilitator before
  our own relayer; a refusal about the payment itself is never retried.
Privacy:
- When the facilitator that settles Robinhood Chain publishes settlements on a
  public index (`FACILITATOR_PUBLIC_INDEX_CHAINS`), the privacy page names it
  and what it publishes, the terms, `/.well-known/x402`, llms.txt and the
  Robinhood Chain page point there, and the pages print the date it began.
Operations:
- The operator view of first-call grants counts refusals of wallets that
  never paid by reason and route, apart from returning buyers, so a route a
  newcomer wanted shows up by name.
- Every Playwright install in CI goes through the bounded apt helper
  (`scripts/ci-apt-install.sh --playwright-chromium`), and a guard fails any
  workflow step that runs apt directly.
- The listing pass and the other catalog buy scripts send
  `Prefer: respond-async` to slow routes and follow the job to its answer; a
  failed job counts as a failed buy, and records keep a job's state, never
  its link.

### 2026-11-05 (x402 2.30, a wider unproven lane, one spend workflow)
Payments:
- The x402 libraries are 2.30.0 and mppx 0.17.1. A money or identity check
  that runs before verify or settle and fails refuses the payment with a 402 and charges
  nothing. A Tempo charge whose broadcast is rejected as a replay recovers its
  receipt instead of answering a new 402.
Router:
- On Base an unproven seller is tried up to $0.05 a call (was $0.01), only
  after every proven candidate, paid at its own live 402's payTo, with at most
  $0.25 a day per seller (`SOR_BASE_UNPROVEN_SELLER_DAILY_USD`) and $5 a day
  across all unproven sellers (`SOR_BASE_UNPROVEN_DAILY_USD`).
- Route-execute is graded step by step in CI: 56 fixed tasks run the real
  paid server, resolver and payer against stub sellers and check every step
  from the candidate set to the receipt. The unproven lane reads the same
  verdict as the public label, at the seller's live payTo.
- The lane's terms name only the daily caps that are switched on, and the
  seller-trust and seller-dossier examples show the lane as the tool answers.
- The per-seller cap keys a path-scoped seller on its origin plus prefix, so
  tenants on one host keep their own day. Each cap window keeps a running
  sum, rebuilt from the window when invalid and at least daily, so an older
  build during a deploy overlap cannot drift the cap.
Tools:
- `linkedin-article` takes images only from fast-tier links its resizer can
  read; the fast tier still serves WebP to buyers.
Security:
- A standing red-team suite runs in CI against the MCP connector, the seller
  judge, decide, the fetch guard, the router's payer and report prose. MCP
  refusals quote an echoed name as data, and the listing and judge screens
  read markup-split, lookalike and tool-abuse wordings of the same text.
- In FREE_MODE, identity-bound routes take no wallet identity from an
  unverified payment header. `TRUST_PROXY_HOPS` defaults to 0 when unset,
  with a boot warning (set 1 behind one edge proxy). MCP prompt arguments are
  quoted as data. A paid server answers a job created by a FREE_MODE server as
  not found.
Upgrade note:
- `TRUST_PROXY_HOPS` unset now reads 0 (it read 1), and an explicit 0, which
  used to read as 1, is honored: set `TRUST_PROXY_HOPS=1` behind one edge
  proxy. With no hop trusted, the server warns once when a loopback or private
  peer sends X-Forwarded-For. Without it, every visitor behind the proxy reads
  as the proxy's one address and shares its rate limits.
Limits:
- The unpaid price-check budget counts per client address (an IPv6 /64 as
  one) whatever the User-Agent; a named indexer or search crawler reads
  against ten times the budget on its address, and only our signed probes are
  exempt. On the one address Cloudflare Workers share, each User-Agent gets its
  own budget under a ceiling for the address.
Monitoring:
- The heartbeat signs its paywall read, the status Worker pages "Paywall not
  observed" after three unobserved runs, and both read the unpaid price-check
  budget's 429 as not observed, never as a paywall failure.
Index:
- A failed paywall check is re-run after 24 hours and when a seller registers
  again, and the check skips a templated route.
Gateway:
- `/v1/images/fast` now falls over to Recraft V4.1 Flash (WebP) and
  `/v1/images/generations` to MAI-Image-2.6 Flash (PNG), ahead of the GPT-5
  Image Mini link's upstream expiry; the former id is still accepted in
  `model`. The live model guard checks every image, video and speech link's
  upstream expiration date.
- `/v1/audio/speech` and the `/api/tts` backups move to MAI-Voice-2.1 and
  MAI-Voice-2.1-Flash ahead of the 2.0 models' upstream expiry, with a
  distinct English voice per voice name; the former ids are still accepted.
Pages:
- Operator pages tell search engines not to index them, and the sitemap lists
  only pages that are their own canonical.
- Structured data names one site entity, Agent402, part of Havok Holdings
  LLC, as every page's author and publisher.
- Report, skill, blog, guide, docs, category and marketplace pages show a
  breadcrumb trail that matches their structured data, and seeded SEC report
  pages carry the date of the newest filing they show.
Surfaces:
- The agent hosts guide adds Agent402 to a HarnessRouter workspace as a
  remote MCP server under Add-ons (`/harnessrouter`).
Operations:
- The spend jobs run from one workflow, `spend.yml`, each behind the same
  approval. Only the listing pass is scheduled (weekly, still waiting for that
  approval); every other job runs on dispatch.
Packages:
- agent402-mcp 0.13.28 runs on x402 2.30 and MCP SDK 1.32.2.

### 2026-11-05 (Audio-only decoding, refused redirects answer 400, documented gateway fields)
Tools:
- `media-info`, `audio-convert` and `audio-normalize` decode audio streams
  only. `media-info` still lists every stream: a video, image or subtitle
  stream is read from the container headers and carries `decoded: false`,
  with null for a resolution only its decoder would know. A file with no
  audio stream converts to nothing and answers 422, as before.
- `render` and `screenshot` answer 400 (not charged) when the page's
  navigation is redirected to a host the browser may not load, instead of
  rendering the refusal as the page.
- `html-frames` runs documents in a browser of its own with the JavaScript
  JIT off, so WebAssembly is not available to a document; plain script,
  canvas, SVG and CSS animation render as before. After 5 failed documents
  from one payer in 10 minutes, the next answers 429 with Retry-After.
- `a2a-card-fetch` answers the address check's 400 for a host it may not
  reach, the same answer every URL tool gives.
- URL tools answer 503 with Retry-After when this server's resolver cannot
  answer a lookup, and the one 400 for a name that does not exist. A host
  name without a dot is answered with that 400. `favicon-grab` refuses a
  non-http scheme.
Gateway:
- The Responses and Messages wires pass each input item, content block and
  tool on with its documented fields only.
Index:
- A seller registration naming one of this server's own hosts is refused.
- A seller listing with a number, object or array where text belongs is
  stored with text fields: numbers become their digits, anything else is
  dropped, and every seller page, route and search reads it as text.
- The index keeps at most 5000 tools per seller (`INDEX_SELLER_TOOL_CAP`),
  described tools first. `/api/index` rows and `?seller=` carry `toolsTotal`
  (what the seller lists) and `toolsCapped`; /marketplace shows "N of M tools"
  for a capped seller, and its listing count reads what sellers list.
- A seller listing that fails to read is skipped on its own; every other
  seller still routes. `/api/gateway-status` gains `containedTurns` and
  `brokenListings`.
Gateway:
- On the Messages wire, a text block's citation text counts against the
  tier's input cap, as its own text does.
Reports:
- A public report's JSON has its own address, `/reports/public/<id>.json`.
Packages:
- agent402-client 0.8.22 resends its own request once when the connection
  failed before any answer (a closed keep-alive socket), with the same headers
  and Idempotency-Key; `retryResets: false` turns it off. A caller's payFetch is
  not wrapped; `resetRetryFetch` is exported to put under a payment wrapper.

### 2026-11-04 (Office files from data, shorter pages, one page per adapter)
Gateway:
- inception/mercury-2.5 leaves the auto tier's fast band ahead of its
  upstream expiration on 2026-11-08, a date every model of its family
  carries. A call naming it is served as itself until that day, then by
  google/gemini-3.1-flash-lite at the tier and price of the route called,
  the swap named in agent402_model_substituted.
Tools:
- New `xlsx-create`, `docx-create` and `pptx-create` ($0.003 each, wallet
  only) turn structured data into a real Office file in one call, answered as
  base64 with its size, content type and filename, the same shape as the PDF
  tools. `xlsx-create` takes sheets of rows (arrays, or objects with an
  optional column order) with a bold, filled, frozen header row by default,
  optional header styling, column widths (auto-sized otherwise) and number
  formats; every cell is a literal value and text that starts with = + - or @
  is written as text with the Text format, never a formula. `docx-create`
  takes a title and markdown (headings, emphasis, lists, task lists, tables,
  code blocks, quotes, rules, links). `pptx-create` takes slides with a
  title, bullets in up to five levels, an optional table and speaker notes,
  plus an optional title slide. Nothing is fetched: a link is written as a
  hyperlink and an image as its alt text linked to its address. Each call is
  bounded (sheets, rows, cells, slides, bullets, table sizes and table cells,
  100,000 characters of text in a request body of up to 2 MB, an 8 MB file):
  an input cap answers 400 naming it, the file size cap and the build
  deadline answer 422, and the file is built in a worker thread.
Surfaces:
- Agent hosts guide: add Agent402 to a Paperclip company as a custom MCP
  server, with the free proof-of-work tools, how paid tools answer on the
  connector, and the per-action Allowed, Ask first and Off settings.
- The home page is five blocks: the hero with the live payments panel, the
  agents and people doors (the free tier in two lines, Decide as a table
  row), three short claims with one row of chain marks, a two-line seller
  block, and four questions. The seven full claims and the comparison table
  moved to /docs#why (/why and /compare redirect there); the seller board
  lives on /leaderboard, the demand ranking on /tools/bestsellers and the
  proof-of-work demo on /playground, each linked from the page.
- /agentic-finance, /sell, /what-is-x402, /what-is-mpp, /faq and /docs read
  shorter: one-sentence openings, one call to action per target, one x402 vs
  MPP table (on /what-is-x402), FAQ questions grouped under headings, and
  /docs titled Docs; /terms states that prepaid credits are not currently sold.
- Chain pages and /marketplace keep their shared legend and scope notes in
  one collapsed "About these figures" block; each framework adapter has one
  page at /integrations/<slug> with its configuration table
  (/docs/adapters/<slug> redirects there); tool, integration and /markets
  pages share one failed-call footnote; openings name the chain count and
  link the one chain list on /pricing; page titles are plain descriptions.

### 2026-11-03 (replay claims at a deploy, pending settles explained, sweeps follow jobs)
Payments:
- While another container may be serving (more than one replica configured,
  the first 120 seconds after a container starts serving, set by
  `DEPLOY_OVERLAP_SECONDS`, or a drain), a paid call on any route answers 503
  with Retry-After when the shared payment store does not answer, before any
  payment is verified or settled. A lone container past that window serves
  fast routes on its own claim, so a store outage does not stop sales; a
  long-running route needs the shared store as before.
- A re-sent x402 payment is matched by its network, signed payer and nonce,
  so two wallets or two networks signing the same nonce are two payments;
  marks an earlier build wrote are still honored across a deploy.
- A settle fallback that answers pending with a transaction is read on chain
  like the primary's, and the call is served once the transfer to us is
  proven. When no noted transaction is confirmed in time, the 402 says so:
  reason `settlement-unconfirmed`, retry `watch-transaction`, the network and
  the transactions to watch, and that a transfer which still lands is booked
  as owed and repaid after on-chain proof. Listed on /x402-test; the
  no-receipt exception on /agents.md, /llms-full.txt and the guides names
  this case beside a timed-out settle and a disconnect during settle.
- A buyer whose connection closes while its settlement is already in flight
  spends no hang-up forgiveness budget: the log reads SETTLE UNCONFIRMED (a
  late transfer is booked as owed) in place of NOT CHARGED, and SETTLE
  WITHHELD when no settlement was sent.
- A settlement sent while the buyer was connected is a settlement outcome
  whether or not the buyer stays: one that fails after the buyer closes
  counts toward the wallet's settle breaker and the composite guard like one
  whose buyer stayed, and one that succeeds records the sale beside the owed
  charge. Before, a close timed into the settle call left the run bounded by
  neither the breaker nor the forgiveness budget. The "settlement sent" mark
  is now set where the charge leaves: a settle the first-call allowance
  skipped or the authorization claim refused is never read as sent, so that
  hang-up spends forgiveness budget as an abandoned run and feeds the
  breaker nothing.
- The Tempo gate and the card gate require the shared replay claim on the
  same rule as the x402 dispatcher: on a long-running route always, and on
  every route while another container may be serving (more than one
  replica, a deploy's overlap window, a drain). With the shared store
  configured but unreachable, a Tempo pull or push credential or a card
  credential is then refused 503 with `Retry-After` before the handler
  runs, before a push transfer is claimed and before a card is captured;
  past the window a lone container serves on its per-process claim. Before,
  both gates took a per-process claim on a store failure, so one credential
  sent to two containers could run twice (a push transfer is already
  final).
- A settled payment's consumed mark in the replay guard keeps the guard's
  default hold (one hour). Only a grant that was not settled (a hang-up
  the forgiveness budget forgave, a first-call allowance) is held to the
  authorization's own `validBefore` plus a margin, since that
  authorization is still live on chain. Before, every settled call was
  held to its `validBefore`, one long-lived key per paid call for a client
  signing long validity windows.
- The privacy page says the replay mark is a digest of the payment's network,
  signed payer and nonce, and how long it is kept: about an hour after a
  settled call, and for a grant that was not settled (a forgiven hang-up, a
  served first-call allowance) until the authorization's own validBefore
  plus ten minutes. The `readsOnly` list under `payment.dataHandling` on
  /.well-known/x402 names the same mark with the same hold.
Tools:
- An upstream read that would start with under 5 ms of its budget is refused
  as the budget's deadline before any request leaves, instead of leaving with
  a cap too small to use.
Surfaces:
- A seller's own rows on `/api/index?seller=` carry the same `executeVia`
  fields as route rows (callable now, its lane, or when it becomes eligible).
- html-frames' published example fits its 402 whole; a paid sweep that meets
  an example the 402 shortened replays the full one from /openapi.json
  instead of the placeholder.
Operations:
- The Bazaar keep-alive sweep follows a slow route to its settlement: a route
  that refuses a synchronous paid call is called again with `Prefer:
  respond-async` and its job polled at the Retry-After it names until it
  succeeds or fails. A failed job's status and body are read from its error,
  and it is never retried as a second paid job.
- The deploy job validates the new build's flagship Bazaar listings after the
  deploy is verified, keyless, up to three runs a minute apart: a clean run
  passes, an INVALID run with no clean run fails the job, and three unreadable
  runs warn.
- Every shared-store wait (the hang-up ticket, the per-payer spend reserve,
  journals, idempotency, the first-call store, the shared market-data and
  geocoding reads, the cache, the database ping, lease release, the shared
  limiters) counts loop time, so an answer that landed while the loop was
  held is read before the deadline expires instead of being booked as a store
  that did not answer.
- The revenue snapshot's boot warm-ups (a scan of every rail over public
  chain RPCs) are off under `X402_INDEX_CRAWL=off`, `X402_SYNC_ON_START=false`
  or `REVENUE_WARMUP=off`; before, two of them ran on every boot that
  configured a wallet, test boots included.

### 2026-11-03 (onchain-sql, metered chat, seller registration)
Router and index:
- Self-serve seller registration holds 4,000 submission slots (was 2,000,
  which filled with live sellers), set by `INDEX_MAX_SUBMITTED_SEEDS`. A
  seller that has settled payments gives its slot back after 90 days with
  no successful probe (`INDEX_SETTLED_RELEASE_AFTER_DAYS`; it was never
  released); other origins after 30 days as before. A released seller's
  registration and tenure survive, and it re-registers into a free slot.
Tools:
- onchain-sql is $0.040 a call (was $0.020), and a call sends the query
  service at most 3 queries: the query itself and up to 2 recovery runs (the
  row-size measure, then the filtered run or a small re-run). A call that
  reaches the cap without an answer is the uncharged 422 with
  `hint: "narrow-query"`; the original query is never resent, and small rows
  served from the re-run are marked truncated with a note naming the cap.
  The onchain-analyst pack follows the tool's price.
- onchain-sql: a query whose result is too large for the query service to
  send (its instant internal error) is run again with LIMIT 10, again while
  the call's query budget holds (a small result of this kind still fails now
  and then). Fewer than 10 rows back is the whole result and is served
  complete. Rows so small the whole result could not have been too large
  mean the original is sent once more when the budget still holds a query
  (a query at the subquery depth limit, which skips the row-size measure)
  and served whole; refused again, or with no query left, the 10 rows are
  served marked
  truncated (`recovered: "result-size"`, `rowBytes`, `resent` and
  `refusedAgain` after a second refusal) with a note saying which.
  Otherwise the 10 rows are served marked truncated with a note giving the
  row size and the LIMIT that keeps an answer under about 500 KB. When even
  10 rows do not fit, the answer says to select fewer or narrower columns.
- onchain-sql: the query service refuses to send a result that holds a row
  over 64 KB (measured: a 65,520-byte row is sent, a 65,540-byte row is
  not, while ten 30 KB rows are). On that refusal the tool now measures the
  rows in SQL, serves up to 1,000 of the rows under the limit and says how
  many were omitted and why (`recovered: "row-size"`, `rowsOmitted`,
  `omittedReason`, `rowLimitBytes`, `maxRowBytes`, `note`), instead of
  blaming the result's size; a query already at the service's subquery
  depth limit keeps the small re-run. The match count is never below the
  rows served plus the rows omitted, and an answer whose measure saw a
  different set of rows than the run that served them (a query with no
  ORDER BY) says so (`countsFromSeparateRun`). The texts that explain the
  service's instant internal error state its rule: a row over 64 KB is
  never sent, and a whole answer under about 500 KB usually is.
- onchain-sql takes SQL up to 60,000 characters (was 10,000; the query
  service answered 48,000-character queries when measured, and the old cap
  refused real queries).
- onchain-sql returns at most 1,000 rows per call: a plain SELECT is sent
  with an outer row cap, and a result cut at 1,000 says so in fields
  (`truncated`, `complete`, `matchedIsLowerBound`, `note`, `maxRows`).
  Queries opening with WITH, or carrying SETTINGS or FORMAT, are sent as
  written. A query ending in a comment or a semicolon is accepted. A query
  already two subqueries deep (the query service's limit) takes the cap in
  its own outer LIMIT instead of the wrapper, which the service refused as
  one level too many; a syntax error the service places by line is named
  on the query as written.
- onchain-sql: a query on solana.instructions that filters, groups, orders
  or aggregates needs a block_time range and is refused before the call
  (400, `hint: "add-block-time"`) with the clause to add; a bare sample or
  count is sent.
- onchain-sql: a query the service cuts off after its answer window of
  about 10 s is answered with how to narrow it (`hint: "narrow-query"`):
  a 422 when the service still answers a known-good query on the same
  table, a 502 when it does not; a fast 5xx is tried twice, then answered
  502 with the same hint. For Solana the answer names the span the query
  covered and a day of block_time as the range to start from. At most two
  buyer queries run at once per server; a third is refused 429 with a
  retry time, uncharged. The description no longer lists hyperevm.events.
- Tool error answers carry a short `hint` code when the tool sets one.
- The metered chat route refuses a model id missing from the upstream's
  live chat model list with a 400 before payment, naming the nearest ids it
  serves (a model with a same-family successor is still served).

### 2026-11-02 (agent front door)
Surfaces:
- /llms.txt (after its title, summary, base URL and full-text link),
  /agents.md and the MCP server.describe answer open with the same
  three-line front door: the first call (web.search, with web.answer beside
  it) at its catalog price; access with no account or API key, led by the
  proof-of-work tools that run free with no wallet (counted from the
  catalog, listed at /api/pow), then pay per call in the stablecoins and
  over the wires this server offers (named from its live configuration);
  and when to use the service and when not to, linked to /agents.md.
  server.describe's startHere.firstJob opens with the same first call. With
  FRONT_DOOR_402=on, the unpaid 402 body also carries the access line and the
  /agents.md link (off by default). Rails and wire detail follow unchanged.
- New /agents.md (text/markdown, free): the front door, then "When a call
  fails" (four recovery lines, each scoped to where it holds), then how to
  connect, pay and find more tools. Linked from /llms.txt, listed in the
  sitemap and robots.txt.
- The OpenAPI info description and the /.well-known/x402 summary lead with
  what the first call returns for its price.
- The Bazaar listings of web search, web answer, news search and browser
  render say what one call returns; the search and news sample outputs
  show two results with a matching count.
- When shareable answers are enabled (`ANSWER_SHARE=on`, off by default),
  web.answer takes `share=true` (same price): the answer
  also carries `share: { url, cardUrl, expiresAt }`, a public page of the
  question, the answer and its cited sources with a 1200x630 preview card,
  written only once the call settles and kept 30 days (then 410 expired for
  90 days; the operator can remove a page, 410 removed). The question is
  labeled as the caller's; the record is at /answers/<id>.json. The page is
  not indexed; /privacy describes what it keeps.
Payments:
- A Solana payment refused because the paying wallet has no USDC account
  or less USDC than the price now says so (reason no-token-account or
  insufficient-funds, retry fund-wallet, Retry-After 300) and asks for the
  wallet to be funded or another listed network, instead of asking for a
  fresh signature. A wallet refused this way three times in ten minutes
  gets the same answer without a new check until its Retry-After passes.
### 2026-11-02 (paid answers on a pending settle)
Payments:
- An EVM payment whose transfer confirms moments after the facilitator stops
  waiting for it now receives its answer, instead of a refusal and a later
  refund: when a settle comes back pending with a transaction, the server
  reads that transaction on chain for a few seconds and serves the call once
  the transfer to us is proven.

### 2026-11-02 (router on Tempo and MPP, CDP headers in-house)
Router:
- route-execute moves on to the next Tempo seller when a seller fails
  before any payment left, as it does on every other chain; each seller is
  paid with its own freshly signed credential.
- A Tempo seller's error after payment is reported as "it may have been
  charged", unless the chain shows the payment was never taken, which is
  read only when the caller's answer window outlasts the payment's expiry.
- An MPP seller whose own llms.txt example takes a list (for example
  `urls: [...]`) receives a single url, query or id in that shape; the
  receipt's `paramsAdapted` names the rename. An ambiguous case is sent as
  written, and a seller with a published input schema is unchanged.
Payments:
- The CDP facilitator's auth headers are built by the server itself, so a
  self-hosted server no longer installs @coinbase/x402; the same CDP key
  variables apply.
Surfaces:
- /revenue's MPP table shows each rail's last settlement by date, marked
  "ours" when it was our own, as the x402 table does.

### 2026-11-02 (new pro models, 2026-12-11 retirements, MCP install text, lite search, Stellar RPC)
Gateway:
- The pro tier serves openai/gpt-6.1-terra (and its -pro twin) and
  moonshotai/kimi-k3.1-pro, both with a 1M-token context and tools.
- gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro are served as
  themselves until 2026-12-11, then by their named gpt-5.6 successors at the
  tier and price of the route called, the swap named in
  agent402_model_substituted.
- gpt-5-codex and gpt-5-chat-latest, shut down upstream, are served on the
  premium and metered tiers by gpt-5.6-sol, the swap named.
- The metered tier's default model is Claude Haiku 5.5. A call that names no
  model but sends temperature, top_p, top_k, an assistant prefill or a fixed
  reasoning budget is served by Claude Haiku 4.5 instead of a 400; /v1/models
  and the route descriptions name both.
- The base tier falls back to gpt-6-luna, then deepseek-chat, when the
  requested model has no available host, as the nano tier does.
- Judgment routes run Jev 1.14.0.
Surfaces:
- server.describe, llms.txt and the README offer the hosted connector at
  https://agent402.tools/mcp in place of an add-server form that has closed.
- The hosted connector can serve every skill pack as an Agent Skill over the
  MCP Skills extension (skills/list, skills/get, resources/read of
  skill://agent402/<pack>/SKILL.md), offered only to a client that declares
  the extension; off until MCP_SKILLS=on. Prompts are unchanged. A pack whose
  tool runs free with proof-of-work says so, with the wallet price as the
  alternative.
Packages:
- agent402-mcp 0.13.27 carries the same server.describe install text, and
  every install pin names it.
Tools:
- exa-search accepts type "lite": the fastest search, served from cached
  pages, with every filter the tool takes. Its published example runs it.
Payments:
- Self-hosters can add the stablecoin issuer's facilitator as the last
  settle fallback on Base and Polygon (`CIRCLE_FACILITATOR_EVM_FALLBACK=on`,
  off by default): exact USDC only, reached only after every earlier settler
  refused before broadcasting. It is tried only on a chain the issuer's
  /supported lists, read again every 10 minutes
  (`CIRCLE_EVM_SUPPORTED_REFRESH_MS`).
Facilitator:
- On pubnet an RPC already on version 30 is tried first, ahead of the
  Protocol 30 vote, and startup logs each RPC's version with a warning for one below protocol 30.

### 2026-11-01 (x402 2.29 libraries, model "default")
Payments:
- The server runs the x402 2.29 libraries (core, express, evm, svm,
  stellar, avm, fetch, extensions) and mppx 0.13.6, and agent402-mcp 0.13.26
  runs x402 2.29 core, evm, svm and fetch. The 402 challenge a buyer echoes
  back is unchanged in size, and a free-tier tool's 402 body still leads with
  its proof-of-work option.
- The router pays an Algorand seller that advertises the full genesis-hash
  network id, echoing the seller's own accept.
Gateway:
- Model "default" on any chat wire is served as the tier's default model,
  exactly as an omitted model is, and the metered 402 quotes it that way.

### 2026-10-29 (transactions page updates itself, cleanup)
Surfaces:
- An open /revenue page reads its figures again every minute while the tab
  is visible (the headline and the rail and MPP tables; the chart every fifth
  minute), for the same date range (a preset range moves with the day). A failed read keeps
  what is shown.
- /revenue's timestamp line says when the payment figures were last read
  from the chains (every 5 minutes) apart from the rail status scan behind
  the Status column (every 4 hours).
Packages:
- agent402-mcp 0.13.25 accepts every rail by name in AGENT402_NETWORKS
  (monad, celo, avalanche, sei, optimism, stellar and algorand joined base,
  polygon, arbitrum, robinhood, arc and solana); a raw CAIP-2 id still works.
Tools:
- dex-pair, dex-pool and dex-quote answer on a deployment without a provider
  key, reading public nodes the way evm-rpc does.
Payments:
- On Algorand the route-execute tiers settle to the router's own spending
  wallet, as they do on Base. Every other route on Algorand settles to the
  treasury as before.

### 2026-10-29 (metered default, speech quotes, sale paths)
Surfaces:
- The metered gateway (/v1/metered/chat/completions and its Messages and
  Responses twins) is the default way to call a model on /llms.txt, the
  openapi guidance, SKILL.md, the connector's server.describe and
  payment.info, the home page, the FAQ, the x402 guide, the README and the
  wiki: the 402 quotes the request from its body (the input estimated from its
  tokens with headroom, plus max_tokens), and on x402, Tempo and credits
  settlement never exceeds that quote; a card payment adds the processor fee.
  The flat tiers stay as the predictable-price option, and a flat chat tier's
  unpaid 402 names its metered twin in meteredTwin.
- A retired route's 410 carries a Sunset header with its retirement date and,
  when a replacement is live, a Link header with rel="successor-version"
  naming it; the retired pairwise converters name /api/unit-convert. The JSON
  body is unchanged.
- /api/revenue's cacheSeconds is the HTTP max-age it sends;
  refreshesEverySeconds and nextRefreshAt state the cadence of the rail scan
  behind it.
- The privacy page (dated 2026-10-29) says the sales ledger keeps how a paid
  call arrived.

Speech:
- /api/tts and /api/tts-hd are quoted per request from the length of the
  text: a floor plus a per-character rate, rounded up to the next $0.001, so
  2,000 characters costs what the flat price did. The cap stays 2,000
  characters on both. The 402, Tempo and credits all read the quote;
  /api/pricing (quoteRange, quoteFormula), /openapi.json, the tool pages and
  /llms-full.txt publish the range and the formula. /api/dub keeps its
  2,000-character cap and its price; /api/tts-lite stays flat.
- /api/tts and /api/tts-hd are called directly: route-execute refuses routes
  quoted per request, so the 402 carries the real price.
- Catalog lines in /llms-full.txt read "from" the floor on every route quoted
  per request.

Packages:
- agent402-client 0.8.21 takes a userAgent option (a calling package's own
  product token, sent before the client's). agent402-mcp 0.13.24,
  agent402-agentkit 0.1.10, agent402-ai-sdk 0.2.12, agent402-anthropic-tools
  0.1.13, elizaos-plugin-agent402 0.2.10, agent402-google-adk 0.1.12,
  agent402-langchain 0.2.12, agent402-llamaindex 0.1.13,
  agent402-openai-agents 0.1.13, agent402-openai-tools 0.1.13,
  agent402-strands 0.1.13 and agent402-langchain 0.1.6 on PyPI name
  themselves in the User-Agent of every request; the adapters that pass it
  require agent402-client 0.8.21 or later. agent402-openclaw 0.5.8 ships its
  README's metered-default wording.
- agent402-mcp 0.13.24 pins viem, @solana/kit and @modelcontextprotocol/sdk
  to exact versions, so an install resolves the signing libraries it was
  tested with. agent402-tollbooth 0.10.8 accepts the x402 packages from 2.0.0
  up to, not including, 3. agent402-openclaw 0.5.8, agent402-agentkit 0.1.10
  and elizaos-plugin-agent402 0.2.10 cap each optional peer below its next
  major (the x402 packages and viem below 3, @coinbase/agentkit below 1, zod
  below 5); agent402-ai-sdk 0.2.12 caps ai below 8 and agent402-llamaindex
  0.1.13 caps llamaindex below 1.

Operations:
- Each sale records the path it arrived on: the hosted connector's loopback,
  one of our client packages by its User-Agent product token, or HTTP; rows
  recorded before read unknown. The operator sales and tool-failure views
  group by that path, and an operator cohort view lists wallets past a
  per-day distinct-tool or per-hour call threshold beside a daily series
  without them. Public figures are unchanged.
- An operator test wallet that pays the Gateway batched route is booked as
  our own traffic.
- A catalog call served on the free proof-of-work or trial tier that ends
  in a 5xx counts on its own lane of the operator tool-failure view, beside
  a per-rail breakdown; the toolFailures word on /api/gateway-status reads
  paying buyers' outcomes, and free outcomes only when a tool fails nearly
  every free call.

Limits:
- A request body nested more than 64 levels deep answers 400; a compressed
  request body (any Content-Encoding) on the large-upload routes answers 415;
  a large upload while this host's in-flight upload budget, or one address's
  share of it, is full answers 503 with Retry-After; repeated unpaid large bodies from one address to a
  quoted route answer 429; a PDF whose streams decode past the processing
  limits answers 422, and a PDF call while the PDF workers and their queue
  are full answers 503 with Retry-After; base58 text is capped at 4,096
  characters (400 past it). None of these is charged.

Live view:
- Where a network holds the event stream back, the page switches to short
  polls of /api/poll after 8 seconds and keeps updating; its status label
  reads the connection, so a quiet minute on a working connection reads live.

### 2026-10-29 (payments, gateway, router, connector)
Payments and refunds:
- A card report bought at checkout is generated from the Stripe webhook as
  well as from the success page, so a buyer who closes the tab still gets it.
- An async job or MCP task whose settled answer was lost is booked as a debt
  at the price the buyer paid on its chain (premium and floor included, or the
  metered amount), with the x402 settle receipt as proof.
- A streamed metered call paid with prepaid credits is debited at the usage
  its last frame reports, not at the quote held when it started.
- A card report refund that could not be sent is read on the refundsOwed word
  of /api/gateway-status, so the status probe and the heartbeat page on it.
- A buyer that leaves while its payment settles is charged; a resend of the
  same payment voids the debt and is served the answer, and a resend after
  the refund was paid is refused. A hang-up forgiveness ticket is priced on
  the chain the verified header names.
- A refusal on a Tempo push payment says the transfer was claimed and a refund
  is owed; copy that says a refusal is not charged names x402, the rail that
  holds on.
- A credits pack refunded in full before its claim mints no key; a partial
  refund mints net of it; after minting, a refund takes its amount off the
  balance and a full refund or a dispute disables the key. A disputed
  subscription payment drops the subscription from the active list until the
  dispute is won, which also re-enables a key the dispute disabled.
- The unpaid-quote limiters and the gateway cache count a payment header only
  when it decodes to a payment on a chain this server sells on.
- agent402-client 0.8.20 pays the Circle Gateway batched accept on Arc and
  Base with the gateway option (an EIP-712 signer whose address holds a USDC
  deposit in Circle Gateway): the authorization is signed under the Gateway
  domain the accept carries, the caps hold before the signature, a pending
  settlement is resent with the same header, and a 402 with no batched accept
  falls back to the payment fetch. Off by default. A refusal for a short
  Gateway balance says to deposit, not to fund the wallet, and reads no wallet
  balance. The mechanism is on the wiki's Circle Gateway page and in the x402
  guide.

LLM gateway:
- A reasoning or thinking budget is fitted under the output cap the price
  covers on the chat, Messages and Responses wires, or refused with a 400
  when the provider's floor leaves no room.
- /v1/audio/speech stops walking links once its timed-out budget is spent,
  and a stream the upstream dropped after its first frame ends with an SSE
  error frame instead of silence.
- o4-mini is served by gpt-5.6-terra and the answer says so in
  agent402_model_substituted; the premium tier no longer lists it.

Router and index:
- A Solana, Stellar or Algorand x402 payer is screened against the sanctions
  list after its payment verifies, as an EVM payer already was; a listed
  signer is refused before the tool runs.
- A Solana payer's route-execute leg runs under a time budget, as the
  Algorand and Tempo legs do; a resolve that used it up is refused before
  anything is signed.
- Purchases the router makes with our own wallets never count toward a
  seller's settlement proof, on every source the floor reads.
- /api/route serves a seller's name, homepage, description and tags through
  the same listing screen as the index, and our own catalog is recognized by
  canonical host, a redirected manifest included.

MCP connector:
- server.describe no longer lists the client names seen since boot.
- A paid call is booked once, by the route it reaches.
- A paid blocking call to a slow route from a client without the tasks
  extension is refused before any payment, with the guidance the HTTP route
  gives; the free-tier limit copy says the figure is shared across replicas.
- tasks/cancel reaches a task running on another replica.

Surfaces:
- Each chain's settlement premium is published as payment.premiumUsdByNetwork
  on /api/pricing, in /llms.txt, in the openapi guidance and on the
  connector's payment.info, beside the per-chain floors.
- Algorand mainnet is offered under its 32-character CAIP-2 id; a payment
  naming the older full-hash id still settles. agent402-client 0.8.20,
  agent402-mcp 0.13.22 and agent402-openclaw 0.5.7 read both spellings; the
  earlier client matches only the old id. agent402-mcp 0.13.22,
  elizaos-plugin-agent402 0.2.9 and agent402-agentkit 0.1.9 describe a
  credits key as sold or already issued, and the mcp package shows a buy link
  only while the service's /api/pricing says credits are on sale.
- /health answers cross-origin requests, and a cdnOrigin word on
  /api/gateway-status reports whether a CDN-range peer reached the origin
  without its edge secret.
- /.well-known/x402 states under payment.dataHandling that payment
  annotations are not read as readsAnnotationFields, which replaces
  readsPaymentMetadata; the privacy page names readsOnly and
  readsAnnotationFields.
- The router's dispatch legend on /api/index carries settlementNetting (on or
  off) and its self-funded reason says it is read only while netting is on; a
  seller's historyLegend says a crawl outcome counts the routes found, from
  the manifest or from an OpenAPI, agents.json or llms.txt read.
- The home page labels a seller whose name reads as a page title by its host.
- The privacy page carries a rights section for readers in the EU and the UK,
  and its backups wording names the state database.

Operations:
- The operator view of a public surface reads X-Operator-Token only; an
  Authorization header there is a buyer's credential. An operator session is
  known on every operator route across containers.
- The nightly backup runs once a night across replicas.
- Deploy and probe steps that run package code see no job secret.
- @hono/node-server 2.1.3 in the root and mcp overrides; the agentkit-live
  lockfile installs again.

### 2026-10-28 (credits)
- Prepaid credits are a prepayment for Agent402's own services, for business
  and developer use: not cash, not transferable, never expiring, with no fees.
  The terms and privacy policy (both dated 2026-10-28) say so, and the
  checkout shows the rules.
- Routes that buy from an outside seller with our wallet (the router's execute
  tiers, seller-payability, decide-execute and the flight routes) take a
  wallet payment over x402 or MPP on a chain; prepaid credits and per-call
  card payments are refused on them with reason third-party-purchase.
- One buyer may buy at most $1,000 of credits in any 24 hours, matched by
  email or card; a purchase past that is refunded in full and issues no key,
  decided one buyer at a time across servers.
- A decision paid with prepaid credits or a card earns no execution credit, so
  card-funded value never pays decide-execute.
- An unspent credits balance under $10 is refunded on request, and a refunded
  or disputed purchase disables only the key it issued.
- Unknown or malformed credits keys are counted per client and shown to the
  operator; a valid key is never refused because of them.
- Credits checkout asks for a billing address, offers a business tax ID field
  and requires the business-use and terms answers, which the key keeps. A
  buyer billed in the EU or the UK enters a VAT number, or the purchase is
  refunded and issues no key. Prices are the same everywhere and include North
  Carolina sales tax on generated speech, audio and video for a buyer billed
  in North Carolina by card, which each of those tools' pages states.
- agent402-mcp 0.13.21 lists router.execute only with a wallet key;
  agent402-client 0.8.18, agent402-openclaw 0.5.6, elizaos-plugin-agent402
  0.2.8 and agent402-agentkit 0.1.8 carry the updated credits wording.

## v2.8.1 - 2026-10-28

### 2026-10-28
- The response cache keys each answer on every input the call sends, so calls
  to geocode, place-search, fx-rate, weather-alerts, earthquakes and the other
  cached tools with different inputs never share a cached answer. An answer
  from the backup geocoder is kept for 10 minutes.
- Decide keeps the task's letter case when it reuses a plan, so tasks that
  differ only in a URL path or an address get their own plan.
- Geocoding sends at most one request a second to its primary source across
  the service; a call that would wait longer is answered by the backup
  geocoder.
- unit-convert reads Kb, Mb, Gb and Tb as bits; MB, mb and every other unit
  name stay case-insensitive.
- ens-resolve reads through the ENS universal resolver, so names whose records
  moved (nick.eth) resolve; a name with no owner is found: false.
- Payment verification reads Solana transactions sent as version 1.
- page-change answers to urlwatch, url-watch and watch-page.
- Every paid 402 fits the response-header limit of Node's built-in fetch: a
  route's discovery block trims its input schema first and points to its full
  output example when it would not fit.
- llm-premium serves the retired o3-mini and o4-mini ids with gpt-5.6-terra.
- The Kalshi tools read Kalshi's dedicated API host, every GitHub API call
  names API version 2026-03-10, and hunter-email-verify fills result from
  status when the source leaves it out.
- agent402-mcp 0.13.20: tools that reach the network are labeled not read-only
  and open-world; router.execute and sellers.list are listed only with a
  wallet or credits key, or AGENT402_SHOW_ROUTER=1; every tool description on
  both connectors is at most 400 characters and a paid tool opens with its
  price; install commands are pinned to a published version; no default
  session budget.
- agent402-anthropic-tools, agent402-llamaindex, agent402-openai-tools and
  agent402-strands 0.1.12: the npm listings name every settlement chain.
- The Claude Code plugin is 2.8.1, with its icon, privacy policy link and
  README.

## v2.8.0 - 2026-10-20

### 2026-10-23
- A self-hosted server can offer a Circle Gateway batched option on Arc and
  Base (`GATEWAY_NANOPAYMENTS`, off by default): a second `exact` accept beside
  the plain one, at the same price and to the same payTo, whose `extra.name` is
  `GatewayWalletBatched`. A buyer who deposited USDC into Circle Gateway signs
  each call with no gas, and Gateway settles off chain in batches. A payment
  Gateway has not confirmed yet is answered `402` with `Retry-After`; resending
  the same payment serves it once with no second charge. Where it is on,
  `/api/pricing`, `/.well-known/x402`, `/api/rails`, `/llms.txt`, `/how-to-pay`
  and `payment.info` describe it, and `/revenue` counts its sales from the
  sales ledger as settled off chain, with a withdrawal to the wallet not
  counted again. `scripts/gateway-withdraw.js` moves the Gateway balance on
  chain (a dry run unless `--execute`).
- A request re-sent with the same signed EVM payment, to the same route with
  the same body, is answered from its first answer with no second settlement,
  even without an `Idempotency-Key`, and carries `X-Replayed-Answer: 1`.
  Identity-bound routes, routes with a lasting effect and streamed calls keep
  the explicit-key behavior.
- The settle-failure breaker refuses a wallet only while failures are more
  than a share of its outcomes in the window
  (`GATEWAY_SETTLE_BREAKER_MIN_FAIL_SHARE`), with a hard ceiling whatever its
  settled count (`GATEWAY_SETTLE_BREAKER_HARD_MAX`). A new `buyerRefusals`
  word on `/api/gateway-status` reads `refusing` while the breaker turns away a
  wallet that had settled a call in its window.
- The hosted MCP connector is checked on a schedule by an independent client
  built on the reference MCP SDK, which validates every tool's schemas and
  answer shapes the way a host does.
- A seller's OpenAPI price whose `currency` is a token contract is read in the
  token's base units, so `{ currency: <USDC contract>, amount: "10000" }` is
  $0.01.
- `agent402-client` 0.8.17 and `agent402-mcp` 0.13.19: with a prepaid credits
  key, a spending cap counts the route's own price, not a higher price another
  chain's payment option carries, so a budget lasts as long as it should.
- `agent402-client` 0.8.17 takes `payNetworks`, the chains a pre-wrapped
  payment fetch pays on, and counts the dearest option on those chains (the
  dearest of all when none of a quote's options is on them); without it the cap
  still counts the dearest option on any chain. Its chain names now cover every
  chain the gateway offers.

### 2026-10-22
- Please upgrade the buyer packages: `agent402-client` 0.8.16,
  `agent402-mcp` 0.13.17, `agent402-agentkit` 0.1.7, `agent402-openclaw`
  0.5.4, `elizaos-plugin-agent402` 0.2.7, `agent402-langchain` 0.2.11,
  `agent402-ai-sdk` 0.2.11, `agent402-google-adk` 0.1.11 and
  `agent402-openai-agents` 0.1.12 on npm, and `agent402-langchain` 0.1.5 on
  PyPI.
- Spending caps are checked against the payment that is signed, priced from
  the assets the package knows, so a payment over a cap is refused before it
  is signed, whatever amount the 402 quoted.
- A request that can carry a payment does not follow a redirect. The package
  refuses it and names where it pointed, so a signature or a credits key
  stays with the host you configured; if the new address is the one you
  meant, set it as the base URL.
- A paid call to a slow route (reports, video, the premium image) now sends
  `Prefer: respond-async` for a job link, or `Prefer: wait=<maxSeconds>` to
  wait on the connection. A paid call with neither is answered `400` before
  any payment is taken, so a client that would hang up first is never
  charged for an answer it did not receive. `agent402-client` 0.8.16 and
  later is run as a job on its own, and `agent402-mcp` 0.13.18 with
  `AGENT402_ASYNC=off` sends `Prefer: wait`.

### 2026-10-20
- New tool `dub` (`POST /api/dub`): translates a text into a target language
  and speaks the translation in one paid call, priced as the sum of the chat
  tier and the chosen speech tier and quoted in its 402. The audio comes back
  as raw bytes with the translation in the `X-Dub-Translation` header, or as
  JSON with `json: true`. A failed step answers an error naming the step and
  is not settled on x402. Model-backed.
- New tool `loop-gate` (`POST /api/loop-gate`): decides whether an agent loop
  should continue, stop or escalate after an iteration, with the checks behind
  the answer and a next step. Budget and iteration limits are checked in code
  first, and repeats are found lexically before any model runs. Model-backed
  for the goal and stuck judgments.
- New tool `email-guard` (`POST /api/email-guard`): reads one email the way a
  mail-triaging agent should before acting on it, reporting hidden text,
  invisible Unicode, text present in only one part, links whose text names
  another host, header signals and sentences phrased as instructions to an AI
  assistant, each with evidence and offsets. No score and no verdict.
  Deterministic code, no model.
- New tool `page-change` (`POST /api/page-change`): tells whether a public
  page changed since the last look, with nothing stored on our side. It
  answers a fingerprint of the readable text (a selector narrows it, ignore
  entries drop timestamps and counters), and a line diff with a similarity
  score when the previous text is sent back. Deterministic code, no model.
- New tool `mcp-package-check` (`POST /api/mcp-package-check`): the published
  facts about an npm package that ships an MCP server, read before running it:
  version and package age, maintainers, provenance, install scripts,
  dependency counts, deprecation and the GitHub repository the manifest names.
  Observations only, no score. Deterministic code, no model.
- `/api/tts` and `/api/tts-hd` back up ElevenLabs with Voxtral, then Grok
  voice, then MAI-Voice-2 on the same speech wire, each in all six formats.
- New pages: `/how-to-pay` walks the buyer path on every payment rail, and
  `/speech` covers the speech tools, with routes, prices and examples read
  from the catalog.
- On the MCP connector, audio from a paid call comes back as an audio block,
  with dub's translation kept.
- `agent402-mcp` 0.13.14 requires MCP SDK 1.32.1; the server runs
  follow-redirects 1.16.1 and hono 4.13.13.
- Outbound TLS from the server, the render worker, the Stellar facilitator
  and the canaries refuses a certificate chain through any of eight
  intermediate CAs whose keys are reported recoverable, keyed on each key's
  SubjectPublicKeyInfo hash. `agent402-client` 0.8.14 and `agent402-mcp`
  0.13.15 apply the same refusal to their own requests on a dedicated
  dispatcher.
- `html-frames`: an optional `compare` input (`baseline`, an array of
  `{t, png}` stills, or `baselineUrl`, a second document under the same
  render contract fetched through the public-URL guard) adds `similarity`
  (0 to 1) and `changedRegions` (bounding boxes on a 32x18 grid) to each
  compared frame. A compare by `baselineUrl` renders two documents and is
  quoted at twice the listed price in its 402.

### 2026-10-19
- `/v1/videos/generations`: a request that times out answers 504, which is
  not settled on x402. A wallet payer can send the same request again
  unchanged within 30 minutes to collect the same clip.
- `html-frames`: loading and every `renderAt` together share a 25 s budget.
- Route searches score in their worker thread on production servers again,
  instead of on the main thread.
- Tools whose upstream is billed per call have a daily call ceiling. Past it,
  a call answers 503 until 00:00 UTC, and a 503 is not settled on x402.
- stock-quote and stock-history read up to the last session the daily bars
  hold, so a read over a weekend answers instead of being refused.
- New tool `page-speed` (`POST /api/page-speed`): loads one public URL once in
  headless Chromium on a mobile or desktop viewport and reports navigation
  timings (TTFB, DOMContentLoaded, load), LCP, FCP, CLS and total blocking
  time from the page's own performance entries, transfer bytes, request
  count, the five heaviest resources, render-blocking scripts and styles, and
  console errors. The answer's `measurement` field states that it is a single
  lab measurement from one server location under shared load, not field data
  from real users. Deterministic code, no model.
- New tool `html-frames` (`POST /api/html-frames`): renders a self-contained
  HTML document with all network access refused, calls its
  `window.renderAt(t)` for each requested time, and returns a PNG still per
  time plus a contact-sheet PNG. Script errors and a missing or throwing
  `renderAt` answer 400. Deterministic code, no model.
- A saturated browser pool (render, screenshot and the two tools above)
  answers 503 with `Retry-After`.

### 2026-10-18
- Operators can choose which settlement service Celo tries first with an
  environment switch; the other one then becomes Celo's
  settle fallback. Unset, the order is unchanged.
- /sell has a New sellers section: listing and being paid by the router are
  separate gates, how the unproven lane works, and what each
  `routerDispatchReason` means with what the seller can do about it.
- seller-trust names why our own host is not on the proven lane instead of
  answering an empty `provenBlockers` list.
- demand-radar's description calls `/api/wishes` a free aggregate beacon
  (counts only), which is what it returns.

### 2026-10-17
- `POST /v1/images/edits` edits an image from a prompt and one to four PNG or
  JPEG reference images (JSON base64 or data: URLs, or one multipart `image`
  file, so OpenAI's `images.edit()` works unchanged): one JPEG of about one
  megapixel that keeps the first reference's aspect ratio. Model-backed,
  served by FLUX 3 Image Klein.
- `/v1/images/pro` fails over to FLUX 3 Image Klein (a few seconds) and
  `/v1/images/fast` adds it ahead of its existing failover; both keep their
  1024x1024 JPEG output.
- crypto-news recovers within seconds when every news feed failed once:
  a retry fetches the feeds again instead of repeating the cached failure
  for a minute.

### 2026-10-16
- seller-trust and seller-dossier report both router lanes from the router's
  own verdicts: the proven lane with each route-execute tier that can pay the
  seller, and the Base unproven tier with its ceiling. `routableByOurRouter` is
  true when either lane can pay; `routableAsProven` keeps the proven meaning.
- A crawled seller's price is read the same way everywhere whether the seller
  states it as a dollar label, a number or an object. seller-trust and
  seller-dossier count label-priced routes as paid, and the index re-checks
  them for staleness, price drift and networks like every other priced route.
- Market-data quotes and history answer `503` (nothing charged) when the data
  source stalls mid-answer, and the server instances share one cache of
  market bars, so a repeat read is served without waiting on the source.
- Crypto market tools share their response caches and one request budget
  across server instances.
- A Solana payment quoted by one server instance and paid on another settles:
  every instance names the same fee payer.
- A payment the facilitator reports as already on-chain is served when the
  chain shows it paid this request in full; one signed authorization pays for
  one answer.
- Site pages read cleanly on phones from 360 px wide: tables become cards,
  labels stay whole, and text keeps a readable measure.

## v2.7.0 - 2026-10-15

### 2026-10-15 (second batch)
- `POST /v1/judge/vision` (preview) asks typed questions about up to four PNG
  or JPEG images: noul, choice, score, and box answers (where something is,
  as edges from 0 to 1). Model-backed; built on Jev features its maker labels
  experimental.
- `POST /v1/judge/locate` (preview) finds up to four things in one image, each
  with whether it is there and its box.
- `POST /v1/judge/long` (preview) runs `/v1/judge`'s questions over a document
  of up to about 262k tokens.
- On `/v1/judge`, `jev-latest` is the Jev version we have tested and every
  answer names it; `jev-preview` reaches the newer release.
- `/api/find` corrects a one-letter slip in a long word (`corrected`) and marks
  the nearest matches `weak` when no tool does the task.
- Receipts, usage, attestations, feedback, refund lookups, monitor links and
  Decide quotes read the same record whichever server instance answers.
- Site pages were checked and fixed for contrast, labels, links and keyboard
  access.

### 2026-10-15
- sanctions-wallet now reads OFAC's full SDN XML export. Since it launched
  on 2026-09-12 it read the CSV export, which cuts long entries short: it saw
  about half of the published digital currency addresses, and some Tron,
  Dogecoin and other case-sensitive addresses were stored in the wrong case.
  An address in either group could have been answered as not listed. Every
  published address is now matched exactly as listed.
- Search and routing (/api/find, /api/route and the MCP catalog tools) bound
  every uncached search with a deadline and recover on their own if one
  stalls; under load they answer 503 with Retry-After instead of hanging.
- Every published npm package retries a discovery read that answers 503 with
  a retry delay, a few times and briefly, and never repeats a paid call.
- Data tools that wait on an outside service answer 503 naming the service
  and the step when it does not answer in time, and nothing is charged.

## v2.6.0 - 2026-10-08

### 2026-10-08
- Slow routes (reports, video, the premium image, `/api/decide/execute`)
  accept `Prefer: respond-async` on a paid call: it answers `202` with a job
  link at once, and `GET /api/jobs/{id}` (free) returns the answer when it is
  ready. Payment still settles only on a delivered answer; a failed run is not
  charged. Each of these routes now states how long it can take.
- An `Idempotency-Key` call sent again while the first copy is still running
  gets `409` with `Retry-After` and does not run; a retry after the first
  finishes replays its answer.
- On the chat wires, a model provider that refuses the request itself (for
  example a model with no endpoint for the request's tools) answers `400` with
  the reason instead of `502`, after failover has tried the next model.
- The free SEC company pages show three years of revenue, net income and
  total assets from each 10-K, twelve months of filing activity with the
  reasons for each 8-K, and recent filings; insider pages total the
  open-market flow they show, and fund pages show ten holdings and their
  concentration.
- agent402-mcp 0.13.11 lists `route_and_execute` as `router.execute` (the old
  name still works), and both MCP Docker images include every file the server
  loads.
- The README names the free seller listing at `/sell` near the top.
- A cached repeat on `/v1/embeddings`, `/v1/rerank` or an opted-in chat
  tier is served only to a request that carries a payment, and that payment
  is not charged (x402, card, credits, and Tempo payments the server sends;
  a Tempo transfer the buyer sends before the call is final when sent). A
  request with no payment gets the route's 402.
- `/v1/judge` falls back to OpenAI's Decisions API (`gpt-6-luna`) when Jev is
  unavailable; `model` names which one answers first (default `jev-latest`),
  the answer names the model that served, and `fallbackFrom` says when the
  first was unavailable. The answer shape is unchanged.
- Add `POST /v1/decisions`: OpenAI's Decisions wire, so an OpenAI SDK pointed
  here calls `decisions.create` unchanged and pays per call. Text input;
  `gpt-6-luna` answers first, with Jev as the fallback (`fallback_from`).
- MPP on Tempo: the gate can read the chain for a payment alongside the
  relay (`TEMPO_EARLY_CONFIRM=on`, off by default), and the settle log
  records what that read saw.
- Terms: a "Results from other sellers" paragraph states that Agent402 buys
  such results for its own account and sells them to you.
- Copy states plainly that the router and `/api/decide/execute` buy results
  from outside sellers and resell them; packages agent402-mcp 0.13.10 and
  agent402-openclaw 0.5.1 carry the same wording.
- Add `/fixtures/sample-speech.wav`, a two-voice clip; the `transcribe` and
  `transcribe-pro` examples use it, and `diarize: true` names two speakers.
- The `image-exif`, `image-dominant-color`, `image-crop`, `image-ocr` and
  `pdf-summarize` examples and the document-brief and openapi-audit packs read
  this site's own sample files.

## v2.5.0 - 2026-10-07

Since v2.4.0 (2026-09-18).

### 2026-10-07
- `/api/tts` speaks with ElevenLabs Eleven v4 Turbo and `/api/tts-hd` with
  Eleven v4: each of the ten voice names has its own voice, 21 ElevenLabs
  voices can be named directly, and all six formats are served. When the
  primary model is busy, a backup model serves and the answer names it.
- Transcription takes `diarize: true` for speaker labels and word timestamps
  (ElevenLabs Scribe v2) on `/api/transcribe`, `/api/transcribe-pro` and the
  OpenAI transcription wire, at the same price and cap.
- A speech failure with no backup left reads "temporarily unavailable" and
  carries no upstream error text.
- Most published examples fetch from agent402.tools and its own sample files.
- `/api/find` marks a row weak when only an indexed outside seller does the task.
- Multi-search whose every query is empty is a 400 before any upstream call.
- Seller index: a fallback seller (no `/.well-known/x402`) keeps its catalog
  across a 304, and its `/openapi.json`, `/agents.json` and `/llms.txt` are
  read once per crawl.
- Gateway: more successors for thinly hosted models, served on every wire and
  named in `agent402_model_substituted`.
- Flight search and flight status from outside sellers, off unless configured;
  an answer that cannot be read is an uncharged 502.
- jsdom 30.1.2.

### 2026-10-06
- The local proxy (`npx agent402-openclaw proxy`, agent402-openclaw 0.5.0)
  answers the Anthropic Messages wire: point Claude Code at it with
  `ANTHROPIC_BASE_URL` and each turn is paid from a wallet over x402. The proxy
  relays the x402 settlement receipt to the client.
- The Messages route clamps a thinking budget along with `max_tokens` instead of
  refusing it.
- When every host of a requested model is down, its same-family successor
  serves, on chat, Messages and Responses, named in
  `agent402_model_substituted`.
- `exa-contents` is repriced to its largest accepted input.
- Refund runs survive RPC rate limits: verification retries 429/5xx reads with
  backoff, and the refund ledger routes get their own operator limiter.
- Connector instructions (hosted and stdio, identical) start one fact at
  `web.search` / `web.answer` and a multi-step job at `decide.plan` then
  `decide.execute`.
- `search` answers carry `next` naming `answer`, and `decide` answers name
  `decide-execute`, with route and price from the catalog.
- A task that names several steps gets a free `plan` on `/api/find`,
  `/api/route` and `catalog.find`: each step ranked, with fallbacks.
- New tools: `rsi`, `gcd-lcm` (both free tier) and `fetch-json`.
- `/api/revenue/daily` adds `repeat7`, buyers who paid again within 7 days.
- Every HTML page links `/llms.txt` (`<link rel="alternate">` and a `Link`
  header); `/api/pricing` rows for EVM-only routes carry `networks`.
- `/credits` is `noindex` and out of the sitemaps while credit sales are off;
  `/revenue` is served `no-cache`.
- Public copy, comments and terms match what the code does.
- @x402/* 2.28, @modelcontextprotocol/sdk 1.32.0, viem 2.57.3; agent402-mcp 0.13.9.

### 2026-10-05
- The free (proof-of-work) tier is an allowlist: a new tool is wallet-only by
  default.
- A skill pack with no step config is refused with a 500, never charged.
- `routerDispatchEligible` names the Base unproven-tier exception;
  such rows carry `executeViaCallableNow: true` and `executeViaLane: "unproven"`.

### 2026-10-04
- `/revenue` shows the newest settle on each rail whoever paid, with our own
  runs marked `ours`; each row links to our wallet, never a buyer's transaction.
- `/api/gateway-status` gains a `sanctions` field (`ok`, `stale`, `unloaded`,
  `loading`).
- Upstream rates load from a private table instead of the source.

### 2026-10-03
- Retiring model ids are served by their successors; a `:free` suffix is not
  carried to the successor.
- Our own 402 Index listings are repriced daily when they drift from the catalog.

### 2026-10-02
- A seller can be registered as host plus path prefix; each prefix lists as its
  own seller.
- Header: a "live" link to live.agent402.tools.
- A seller whose crawl is failing keeps its last good catalog across restarts,
  as unhealthy and unroutable.
- Site, machine-readable surfaces and package READMEs corrected to match the
  code; counts, prices, rails and cadences in copy are derived from the catalog.
- Free filing alerts watch 10-K, 10-Q and 8-K and list the filings in the email.
- `/algorand` renders within 8 s when the indexer stalls.
- Index submissions: a quick-tunnel origin's slot is released 3 days after its
  last successful probe, and tunnels hold at most a quarter of the slots.
- Tool pages name MPP only where it is offered; credits refusals point at
  `/api/pricing` while packs are off sale.
- Packages: agent402-mcp 0.13.7, agent402-client 0.8.11, agent402-openclaw
  0.4.5, agent402-tollbooth 0.10.3, ten JS adapters, elizaos-plugin-agent402
  0.2.4, agent402-langchain (PyPI) 0.1.4.

### 2026-10-01
- live.agent402.tools shows x402 payments on Base and MPP payments on Tempo as
  they settle; the home page hero links to it.
- Decide: `POST /api/decide` turns a task into a plan of tools (ours and outside
  sellers with a recently verified 402), with fallbacks and schema-checked
  params; `POST /api/decide/execute` runs it within a budget and returns unspent
  money as a credit. `decide.feedback` records whether a step worked.
- `/revenue` serves its saved reading after a restart and bounds each rail.

### 2026-09-29 to 2026-09-30
- The router may pay a Base seller below the settlement-history floor, under a
  one-cent ceiling, after every proven seller and only at the wallet its own
  live 402 names; the receipt flags it unproven.
- route-execute and seller-payability pay another seller only while the buyer's
  own authorization can still settle afterwards; otherwise they answer 504
  before paying anyone.
- `/revenue` and the chain pages read recent transfers from the settlement
  ledger on every load.
- `/status`: the paid path is observed every 5 minutes by two independent
  observers.
- Seller index: `fallbackErrors` names each fallback file that gave nothing.

### 2026-09-28
- The JSON body of every paywall 402 also carries the PaymentRequired object
  from the `PAYMENT-REQUIRED` header (`x402Version`, `error`, `resource`,
  `accepts`, `extensions`), after this server's own fields. The header is
  unchanged and stays authoritative. A refused payment's body leaves out the
  header's one-line `error`: its `hint`, or an MPP problem's `detail`, says
  what went wrong, and a client that reads `error` first reads that instead.
- Packages: agent402-mcp 0.13.5 (a refused paid call reads as its reason,
  not the offer), agent402-openclaw 0.4.4 (a refused x402 payment reaches
  OpenClaw as one OpenAI-shaped error sentence), agent402-client 0.8.9 (a
  failed call's text falls back to the refusal's hint).

### 2026-09-25
- The tool directory (`/marketplace/tools`, `/api/index/tools`) is built once
  per index change instead of on every page request, and the search index
  indexes a large seller in slices; both showed as event-loop stalls.
- Paid calls come first under load: when the event loop lags or too many
  requests are in flight, free and discovery requests get 503 + Retry-After
  before they are parsed, and uncached searches share a per-second CPU
  budget across all callers. Calls to priced routes and the gateway, paid
  or not, are never shed. Lag sheds only while the loop stays saturated;
  requests queued behind a single slow moment are served.
- Revenue, sales, status, proof and marketplace pages are built at most once
  a minute on the server instead of on every request, and the revenue series
  reads one chain at a time; these were the main event-loop stalls. Once
  built, an expired page is served at once and rebuilt in the background.
  The tool directory rebuilds in slices while the previous one serves, the
  revenue series is built across several turns, and the chain strip on every
  page is computed once per index change. The router holds about a quarter
  less memory for the same index (shared name tokens), so memory cleanups
  pause the server for less time.
- `requestContract` on index rows also reads a JSON Schema the seller declares
  beside a route in its `/.well-known/x402` manifest (`input_schema` or
  `inputSchema`), labeled `source: "seller_manifest"`; a contract from the
  seller's OpenAPI document still wins.
- The index cache is written without blocking the server: each seller is
  serialized once, in batches, where the whole cache used to be serialized
  three times in one pass.
- `/api/route` and `/api/find` answer faster: common words ("to", "for",
  "the") no longer pull most of the index into every search, one request
  scores its query once, and the index rebuild after each crawl runs in the
  background in short slices instead of blocking the server.
- `/api/find` no longer flags a correct answer as a miss because the query
  carries a word no tool mentions ("claims" in "decode jwt token and extract
  claims"): the top result counts as served when it covers at least two
  query terms, half the query's weight, and one term in its own slug or name.
- `crypto-indicators` takes `ohlcv` (0-100) and returns the last N OHLCV
  candles beside the indicators, so spot close, candles and RSI/EMA arrive in
  one call at the same price.
- `jwt-decode` and `unit-convert` descriptions name what they already handle
  (JWT claims and expiration; stones, kilopascals, bar, joules, btu,
  horsepower), so searches in those words find them.
- `stock-history` takes `indicators` (true or a list of rsi, macd, ema, sma,
  bollinger, atr) and `points`, and returns technical analysis computed from
  the same daily bars at the same price, with a plain summary.
- `json-format` takes `sortKeys` and `canonical`; `canonical: true` returns
  the RFC 8785 canonical form and its SHA-256.
- `unit-convert` converts imperial Russian measures: versts, sazhens,
  arshins, vershoks, poods, funts and zolotniks.
- New `cve-lookup` ($0.005): a CVE by id, or a keyword search, with the NVD
  description, CVSS, CWE, affected products and references, joined with the
  EPSS exploitation probability and the CISA KEV entry. This product uses the
  NVD API but is not endorsed or certified by the NVD.
- Seller index: request and response contracts are read through local OpenAPI
  references (`#/components/...`), so a FastAPI seller's required fields and
  guaranteed response paths show as declared instead of partial.

### 2026-09-24
- `polymarket-search`, `polymarket-market`, `polymarket-orderbook` and
  `polymarket-price-history` are retired. Each route answers 410 naming the
  nearest Kalshi tool (`kalshi-markets`, `kalshi-event` or `kalshi-live-data`).
- Model gateway: `openai/gpt-6-luna` is the nano default and leads the auto
  router's fast band; `openai/gpt-6-sol` is served on the pro tier;
  `anthropic/claude-opus-5.5`, the Grok 4.5 to 4.7 models and
  `qwen/qwen3.8-max-prime` get their own cost and reasoning rows, so a small
  budget is not spent entirely on reasoning and qwen3.8-max-prime is servable
  on the metered route. Four DeepSeek ids the upstream removes on 2026-09-28
  (`deepseek-v3.2`, `-v3.2-exp`, `-v3.1-terminus`, `-r1-distill-llama-70b`)
  are refused by name with a successor named.
- `/v1/images/generations` is served by FLUX.2 Pro (GPT-5 Image Mini as the
  failover) ahead of Gemini 2.5 Flash Image's shutdown on 2026-10-02. The wire
  is unchanged: one 1024x1024 PNG per call as inline base64.
- Seller index: a route that is not in the seller's own manifest or OpenAPI
  must answer a live 402 at least every 7 days and leaves the listing when it
  answers 404 or 405 twice at least an hour apart; a 410 removes any route;
  re-registering re-checks every route. `/api/index?seller=` shows
  each route's `declared`, `source` and `lastVerifiedAt`.
- `kalshi-markets` and `kalshi-event` return `yesBidSize` and `yesAskSize`,
  the resting contracts at the best yes bid and ask. Kalshi retires its
  liquidity figure on 2026-10-01 and it already reads zero on live books, so
  `liquidityUsd` is null with a `liquidityUsdNote` wherever Kalshi publishes
  no figure.
- agent402-tollbooth 0.10.2: the Tempo settlement confirm used after a failed
  relay broadcast requires the transfer's MPP memo to be bound to the
  credential's own challenge.

### 2026-09-23
- The model gateway serves Meta's Muse Spark (`meta/muse-spark-1.3`, `-1.2`,
  `-1.1`) and Muse Glimmer 30B (`meta/muse-glimmer-30b`) on the base tier and
  on every route priced by model. "Contributor" listings
  are refused by name.
- /guides/agent-hosts covers Muse Code (MCP over Streamable HTTP or stdio);
  `/muse` links to it.
- A 402 lists the MPP tempo challenge first, so a client holding Tempo funds
  pays over Tempo; a client whose tempo credential was just refused gets the
  evm challenge first for 30 minutes (`MPP_TEMPO_DEMOTE_MS`).
- The hosted MCP connector answers an unpaid paid-tool call with a readable
  tool result whose text names every way to pay and whose
  `_meta["org.paymentauth/payment-required"]` carries the challenges, instead
  of a bare JSON-RPC `-32042`; mppx clients pay it the same way. Refused
  credentials still answer `-32043`, and the tasks path keeps `-32042`.
- `/openapi.json` drops repeated per-operation boilerplate (the 402 walkthrough
  lives once in `info.x-guidance`).
- `/openapi.json` offers an MPP tempo payment only on routes whose 402 offers
  one (not on wallet-identity or long-running routes), and per-request-priced
  routes publish a dynamic price range with null offer amounts.
- The hosted MCP connector declares the MPP methods it accepts in
  `capabilities.experimental.payment`.
- README: a three-line quickstart for paying over MPP and over x402.
- Telemetry records the payment rail each call presented (x402, MPP evm,
  MPP tempo, MPP stripe, credits, proof-of-work); the operator traffic report
  and its daily summary line carry per-rail attempts, paid, refused, errored
  and distinct payers.
- CONTRIBUTING and the issue templates point sellers at
  `POST /api/index/register` instead of a seed PR.

### 2026-09-22
- Say, in fields a machine reads, that `GET /api/index` is one page: `complete`
  (false whenever a seller is absent from this response but present in the
  index), an RFC 8288 `Link` header with first/prev/next/last, `X-Total-Count`,
  and a note that leads with PARTIAL. `perPage` is honoured as an alias for
  `limit`. The seller detail (`?seller=`) now declares `toolsReturned`,
  `toolsTruncated` and `toolsCap` instead of silently cutting the tool list at
  500. `llms.txt` no longer calls the paginated listing a snapshot of every
  seller indexed.
- Read a base-unit `amount` in an index listing as dollars only when the token
  is one we recognise as dollar-pegged: a declared `decimals` no longer sizes an
  arbitrary asset, a declaration that contradicts the chain publishes no price,
  and a figure that cannot be written as a plain decimal is refused.
- Retire contract-inspect, address-profile, token-info, token-holders and
  tx-inspect; the routes answer 410, naming a replacement where one exists.
- Read every `token-risk` token fact from keyless probes; the advertised chains
  are now the ones the token-security probe serves (celo out, bsc in), and a
  source that does not answer refuses 502 or 503 rather than 422.
- Remove the `/api/chain/proxy` verb with the tool it pointed at.
- Add `search-lite` (`GET`/`POST /api/search-lite`, $0.008): up to 5 web results
  (title, URL, snippet) from the same index as `search`, no freshness filter.
  A generic SERP query still resolves to `search` on `/api/route` and
  `/api/find`.
- Publish a `GET` query parameter in `/openapi.json` with the type its schema
  declares when that type is `integer` or `boolean`; both were published as
  `string` beside a numeric or boolean example.
- Price a flat chat route by the model it is asked for: a model that another
  flat tier serves (nano, base, pro, premium) now gets a 402 quoting that
  tier's price and, once paid, is served under that tier's caps, allowlist and
  failover instead of a 400. Applies to the chat, Messages, Responses and
  Gemini wires; the answer carries `agent402_tier`. Catalog prices, `/api/pricing`
  and `/openapi.json` are unchanged.

### 2026-09-21
- Add `POST /v1/judge` ($0.001): typed judgments (a choice from a named set, a
  scored scale, a probability) over a supplied state.
- Accept alternate unit spellings in `unit-convert` (plural/singular, British
  spellings, spaces and underscores, `statute-` prefix); unknown units still 400.
- Add `priceKnown` to `/api/index` sellers, `/api/route` rows and seller detail;
  `priceUsd` is unchanged.
- Accept a seller origin on a non-default port at x402 registration, MPP
  registration and MPP discovery.
- Send `User-Agent: Mozilla/5.0 (compatible; Agent402-Router/1.0; +https://agent402.tools/crawler)`
  and `X-Agent402-Via: router` on every paid call the router makes; `/crawler`
  documents it.
- Count a transfer that matches a wallet's published price as a settlement at
  any size on the seller leaderboard; rows carry `settlementsAbovePerCallCeiling`
  and `transfersSkippedOverCeiling`.
- Accept `?limit=` as an alias of `?top=` on `GET /api/leaderboard`.
- Fix heading order on `/reports`, `/monitors`, `/quickstart` and `/transparency`;
  stop `/leaderboard` printing the same figure twice; trim ~6 KB of repeated nav
  style from every page.
- Fix the `x-tweet` documented example to a real tweet id.
- Retired tools and skill packs answer 410 Gone with the retirement date and the
  live replacement instead of a 404.
- Packages: agent402-mcp 0.13.3, agent402-client 0.8.7, agent402-anthropic-tools
  0.1.8, agent402-langchain 0.2.7, agent402-llamaindex 0.1.8,
  agent402-openai-agents 0.1.7, agent402-openai-tools 0.1.8, agent402-strands
  0.1.8 (corrected READMEs, descriptions and the report price ladder on npm).

### 2026-09-18 to 2026-09-20
- Add Google's native `generateContent` wire on every gateway tier.
- Add `POST /v1/audio/transcriptions` (OpenAI transcription wire, multipart).
- Add `service_tier: "priority"` on the pro and premium tiers (2x list);
  `:nitro` is pinned to the default tier.
- Add `perp-dexs`, `perp-dex-markets` and `perp-dex-limits` on Hyperliquid
  builder-deployed (HIP-3) dexs.
- Add `kalshi-live-data` and `kalshi-weather-index`.
- Add `edgar-13f-datasets` ($0.003) and `edgar-13f-dataset-head` ($0.005).
- Restore `sol-token-holders` (was returning an empty table).
- Move `stock-quote` and `stock-history` onto a licensed equities feed: per-venue
  volume is reported as `venueVolume`, `stock-history` accepts up to 250 sessions,
  the 52-week high/low fields are gone.
- Remove `options-chain`, `premarket-quote`, `stock-dividends`,
  `earnings-calendar`, `dividend-calendar` and the `market-open` skill pack.
- Stop selling prepaid card credits; existing keys keep redeeming.
- Add CORS on the machine surfaces (`/api/`, `/v1/`, `/mcp`, `/.well-known/`,
  `/openapi.json`, `/llms.txt`) with the payment headers exposed.
- Point an under-funded buyer at what its balance covers on the 402
  (`retry: "lower-price-route"`).
- Add input aliases for 20 more required parameter names (`barcode`, `upc`,
  `ean`, `coin`, `prompt`, `html`, `hash`, `mint`, `spec`, `payload`, ...).
- Serve an A2A AgentCard at `/.well-known/agent-card.json` and
  `/.well-known/agent.json`, and the ERC-8004 registration file at
  `/.well-known/agent-registration.json`.
- Seed Base and Algorand settlement evidence from our own crawl as well as the
  facilitator catalogs; a seller's detail view echoes its own description and
  tags; re-registering an origin re-reads its documents.
- Add a Monthly bucket to `/revenue`; rebuild the per-chain marketplace pages as
  a dense table; redact upstream error text on `/api/revenue`.
- Add a disclaimer to `dossier`, `research-deep`, `recall-report` and
  `crypto-indicators` output.
- Refuse `cohere/rerank-4-fast` on `/v1/rerank` by name.
- Fix `email-deliverability` reporting a failed DNS lookup as a missing record.
- Ship the OFL licence files with the self-hosted fonts.
- mppx 0.10.1.

## v2.4.0 - 2026-09-18

- Admit `openai/gpt-6-astra` and `anthropic/claude-fable-5.1` on the premium tier.
- Add top-level `effort` on the Messages wire for Claude 4.7+; refuse `speed`
  other than `standard`.
- Move `transcribe` onto `gpt-transcribe` with a 4-minute cap; cap `tts-lite`
  text at 800 chars.
- Add `/api/chain/<verb>` (35 RPC verbs) and five chain reads: `chain-nonce`,
  `chain-storage`, `chain-pending`, `chain-total-supply`, `chain-erc1155-balance`;
  a contract revert is a 422.
- Add `POST /api/attest` (EAS attestation on Base for a settled call) and
  `POST /api/feedback` / `GET /api/feedback/summary`.
- Answer `/api/route` from a candidate index; validate Exa search categories;
  read Polymarket price history from the Data API.
- Add `/x402-test` (`/conformance`, `/debug`), the payment-refusal diagnostic.
- List a migrated seller once: a verified succession retires the predecessor
  while the successor is live.
- Read a route that answers 200 with no paywall as free; re-registration re-asks
  every learned price.
- Read every OpenAPI payment-annotation dialect and object-shaped manifest prices.
- Default `GET /api/leaderboard` to `include=external`; the host's own row carries
  `self: true`.
- Add `POST /api/seller-dossier` ($0.05).
- Add `sanctions-wallet` and `sanctions-name` (OFAC SDN screening).
- Upgrade `@x402/*` to 2.26.0 and `@solana/kit` to 8.3.0; Node 22.23.2.
- Reorder the settle fallback between the backup facilitators.
- Packages: agent402-mcp 0.13.2, agent402-openclaw 0.4.3, elizaos-plugin-agent402
  0.2.3, agent402-agentkit 0.1.3, agent402-tollbooth 0.10.1 (CLI runs through the
  npm bin symlink again), agent402-client 0.8.4 to 0.8.6, agent402-ai-sdk 0.2.7,
  agent402-google-adk 0.1.7.

## v2.3.0 - 2026-09-02

- Carry the typed output schema on every 402 as `accepts[0].outputSchema`.
- Add `rwa-list`, `rwa-markets`, `rwa-asset`, `rwa-issuers`, `rwa-issuer`
  ($0.003 to $0.006).
- Show `executeVia` only on `/api/route` rows the router will pay now; every row
  and index seller carries `routerDispatchEligible` and `routerDispatchReason`.
- Re-read a manifest-priced route's live 402 weekly so newly added rails reach
  the index.
- Retire `gpt-4.1-nano` and the `openai/o4` prefix; `gpt-5.6-luna` is the nano
  default, `gpt-5.6-terra` joins premium; `/v1/images/fast` fails over to
  `gpt-5-image-mini`.
- Answer a refused MCP payment credential with JSON-RPC `-32043`.
- Retry a failed Tempo subscription renewal in minutes and read the chain before
  re-signing after a timed-out send.
- Run every tool a skill pack advertises.
- Packages: agent402-tollbooth 0.10.0 (MPP on the edge build), mppx 0.9.2.

## v2.2.0 - 2026-08-26

- Add `/agentic-finance`, `/101`, `/glossary` and `/why`.
- Settle MPP natively on Tempo (`tempo/charge`) beside the `evm` method; answer
  rejected credentials with RFC 9457 problem documents.
- Add MPP subscriptions over `tempo/subscription`.
- Offer cards over MPP (`stripe/charge`) on routes priced $0.50 and up.
- Add `/mpp-marketplace`, `/api/mpp-index` and `/api/mpp-leaderboard`.
- Pay MPP sellers on Tempo through the Smart Order Router; `agent402-client` pays
  MPP sellers.
- Add `/reports` (card checkout for finished reports), `/monitors` ($5/month
  watches) and `/credits` (prepaid card credits).
- Add the report products on `/v1`: research (three tiers), market brief,
  dossier, ticker pack, fund, insider, filing, domain audit, recall, token risk,
  token brief, IPO digest and LinkedIn article.
- Add `/reports/insider/:ticker`, `/reports/fund/:manager` and
  `/reports/dossier/:ticker`.
- Add the metered gateway tier (`POST /v1/metered/chat/completions`): each 402
  quotes the request; `upto` and credits buyers settle actual usage.
- Add the Anthropic Messages and OpenAI Responses wires on every tier,
  `POST /v1/rerank`, the grounded tier, images and video routes.
- Rename the MCP tools to dotted names (`catalog.search`, `catalog.call`, ...);
  the snake_case names remain call aliases.
- Retire 40 free-tier tools and 29 skill packs with no external use in 30 days.
- Redesign the site: light theme by default with a dark toggle, self-hosted fonts.
- Packages: agent402-mcp 0.13.0, agent402-client 0.8.2, agent402-tollbooth 0.9.3,
  agent402-openclaw 0.3.1, agent402-agentkit 0.1.0.

## v2.1.0 - 2026-08-17

- Redesign the homepage, `/what-is-x402`, `/sell`, `/tools`, `/leaderboard`,
  `/skills` and `/marketplace`; add an in-browser proof-of-work demo.
- Exclude the host's own row from the seller leaderboard.
- Add four payment rails: Celo, Avalanche, Sei and Optimism (twelve chains).
- Tighten the site Content-Security-Policy.
- Answer MPP (`WWW-Authenticate: Payment`) on every 402 beside x402 (2026-07-24).
- Add external execution to the Smart Order Router on Base and Algorand
  (2026-07-21 to 2026-07-23).
- Return the same 402 on HEAD as on GET.

## v2.0.0 - 2026-07-14

- Retire ~970 generated pairwise unit-converter routes in favour of
  `POST /api/unit-convert`; retired routes answer a 410 naming the replacement.
- Rebuild the catalog to 500+ entries; CI enforces a 400-entry floor.
- Relicense the server to AGPL-3.0; `client/`, `mcp/` and `tollbooth/` stay MIT.
- Add `x402-audit`, the Sales ledger, the x402 Economy observatory, Onchain SQL,
  the CDP onboarding kit, Robinhood Chain (USDG) settlement and the x402 index
  with the Smart Order Router.

## v1.3.0 - 2026-07-12

- Add the federal-data pack and `market-pulse`.

## v1.2.0 - 2026-07-05

- Add 100 skill packs.

## v1.1.0 - 2026-07-04

- Add Stellar settlement and Stripe ACP; six chains.

## v1.0.0 - 2026-06-25

- First public release: pay-per-call tools over x402 (USDC on Base, Solana,
  Polygon and Arbitrum), a proof-of-work free tier, the hosted MCP connector and
  the `agent402-mcp` package.
