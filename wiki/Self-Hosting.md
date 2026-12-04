# Self-Hosting

> **Payment wires:** every paid endpoint accepts **x402** and **MPP** (Machine Payments Protocol) on the same 402 - see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Run Agent402 on your own infrastructure for full control over pricing, data, rate limits, and uptime.

## Why self-host

- **Privacy.** Inputs and outputs stay on your infrastructure, except where a tool's job is to call out: URL fetches, and the upstream APIs whose keys you configure.
- **No rate limits.** You control concurrency, burst policies, and who gets access.
- **Custom pricing.** Set your own per-call prices or run everything free.
- **Reliability.** No dependency on a third-party host; deploy where your agents already run.

## Prerequisites

- **Node.js >= 24.15.0** (the `engines` field in `package.json`; the hosted instance runs Node 24)
- **git**
- **Optional:** Redis (response caching), Postgres (the state database via `STATE_DATABASE_URL`, and analytics/call tracking)
- **Optional:** Chromium + ffmpeg if you want browser/media tools (Chromium via `npx playwright install --with-deps chromium`, ffmpeg from your OS package manager; the project's own `Dockerfile` installs both). Transcription (`transcribe`, `transcribe-pro`) needs ffmpeg for every file except PCM WAV: without it, such a file answers `503`
- **Optional:** OCR language data if you want `image-ocr`: `node scripts/fetch-tessdata.js` installs the pinned, hash-checked files into `tessdata/` (or pass a directory and set `OCR_TESSDATA_DIR`); the project's own `Dockerfile` runs it at build time

## Quick start

### Manual (recommended)

Clone [the repository](https://github.com/MikeyPetrillo/Agent402), then:

```bash
cd Agent402
npm install
FREE_MODE=true npm start        # everything runs free, no wallet needed
```

The server starts on port 3000 by default (`PORT` env var overrides).

### Docker

The repository ships its own `Dockerfile` (Node 24, Chromium, ffmpeg and OCR data, running as a non-root user), so the browser, media and OCR tools work in the container:

```bash
docker build -t agent402 .
docker run -p 3000:3000 -e FREE_MODE=true agent402
```

For persistent state (stats, memory, PoW replay protection), mount a volume at `/data`.

### Railway

1. Fork the repo on GitHub.
2. Create a new Railway project from your fork.
3. Add a persistent volume mounted at `/data`.
4. Set environment variables in the Railway dashboard (see table below).
5. Deploy. Railway builds the repository's `Dockerfile`.

> **Protect in-flight calls across redeploys:** set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=120` on the service (the hosted deploy job sets 120). Without a grace period between SIGTERM and SIGKILL, every redeploy kills in-flight requests. With it, the server's built-in graceful drain lets ordinary active requests finish (up to 75s) before exiting; report composites still running are cut off and answer 503. Settlement runs after the handler and only on a response under 400, so a request cut off this way is not charged on x402. Some calls are paid before they run; a failed one can be retried free with the same payment, or is refunded.

## Environment variables

Set these on your host. None are committed to the repo. This table is the common set: every variable the server reads, with its purpose and default, is in the generated [configuration reference](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/configuration.md) (see [[Configuration]]), and [`.env.example`](https://github.com/MikeyPetrillo/Agent402/blob/main/.env.example) is a commented starting file.

| Variable | Required? | What it enables |
|---|---|---|
| `FREE_MODE` | No | Set `true` to serve all tools free (no paywall, no PoW gate) |
| `PORT` | No | HTTP listen port (default: 3000) |
| `BASE_URL` | For a public deployment | The public origin of your server, e.g. `https://tools.example.com` (default: `http://127.0.0.1:<PORT>`). Links, the resource URL in each 402, the discovery files and the canonical-host redirect are built from it |
| `TRUST_PROXY_HOPS` | Behind a proxy | How many reverse proxies in front of the server append X-Forwarded-For (default 0: the client address is the connection's, and a client-sent X-Forwarded-For is ignored). Set `1` behind a single edge proxy so per-client rate limits see the real client; the server logs a warning at boot while it is unset. Without it, every visitor behind the proxy reads as the proxy's one address and shares its rate limits |
| `WALLET_ADDRESS` | For paid mode | Your USDC receiving address (Base) |
| `WALLET_ENS` | No | ENS or Basename for display (e.g. `agent402.base.eth`) |
| `NETWORK` | For paid mode | Primary chain (default: `base` = Base mainnet; `base-sepolia` for testnet) |
| `PAYMENT_NETWORKS` | No | Comma-separated chains to accept (default: the primary network only), e.g. `base,solana,polygon,arbitrum,stellar,algorand,monad,celo,avalanche,sei,optimism,arc,ink,robinhood`; an extra EVM chain is paid to `WALLET_ADDRESS`; `arc` is configured only with `CIRCLE_FACILITATOR_API_KEY` set (which also adds it to a multi-chain list on its own) and `ink` only with `INK_FACILITATOR_URL`; Solana, Stellar and Algorand each need their own payTo (the next three rows) |
| `SOLANA_WALLET_ADDRESS` | With a Solana network in `PAYMENT_NETWORKS` | Your USDC receiving address on Solana (base58). Unset, the server logs a boot warning and leaves the Solana option out of the 402s it sends |
| `STELLAR_WALLET_ADDRESS` | With `stellar` in `PAYMENT_NETWORKS` | Your USDC receiving address on Stellar (public key, `G...`). Unset, the server logs a boot warning and leaves the Stellar option out of the 402s it sends |
| `ALGORAND_WALLET_ADDRESS` | With `algorand` in `PAYMENT_NETWORKS` | Your USDC receiving address on Algorand. Unset, the server logs a boot warning and leaves the Algorand option out of the 402s it sends |
| `CDP_API_KEY_ID` | For paid mode (or `FACILITATOR_URL`) | Coinbase CDP API key ID (facilitator auth) |
| `CDP_API_KEY_SECRET` | For paid mode (or `FACILITATOR_URL`) | Coinbase CDP API secret |
| `FACILITATOR_URL` | No | Custom x402 facilitator URL for the primary network, used when the CDP keys are unset (the CDP keys take precedence). With neither, only `NETWORK=base-sepolia` boots, on the x402.org testnet facilitator |
| `POW_SECRET` | For PoW tier | HMAC secret for signing PoW challenges |
| `BRAVE_API_KEY` | No | Enables search-kit tools (Web, News, Images) |
| `BRAVE_ANSWERS_API_KEY` | No | Distinct Brave subscription token for the `answer` tool; falls back to `BRAVE_API_KEY` |
| `OPENROUTER_API_KEY` | No | Enables the `/v1` LLM gateway tiers (chat, metered, embeddings, rerank, images, speech) and runs the `/api/llm*`, `/api/image-gen*`, `/api/transcribe*` and `/api/embed*` proxies; the chat, rerank, image and speech routes answer `503` without it |
| `OPENAI_API_KEY` | No | Enables `/api/moderate` and `text-embedding-ada-002`, and is the fallback for the `/api/llm*`, `/api/image-gen*`, `/api/transcribe*` and `/api/embed*` proxies, `/v1/embeddings` and `/v1/decisions`, which also run on `OPENROUTER_API_KEY` alone |
| `REDIS_URL` | No | Enables Redis: response caching (see below), and, across replicas, the shared rate limits, breakers and budgets (`SHARED_LIMITS=off` turns those off), the payment replay guard and idempotency store. A plain `redis://` URL to a public host is refused at boot |
| `STATE_DATABASE_URL` | No | Postgres connection string for the state database; unset keeps state in SQLite and files on `/data` |
| `RATE_LIMIT_REPLICAS` | With replicas | How many server replicas share the limits; set it to the replica count (default 1) |
| `X402_INDEX_CRAWL`, `MPP_INDEX_CRAWL` | No | The seller crawlers that build the x402 and MPP indexes (`/index`, `/api/index`, `/api/route`). They run on a production boot only: `NODE_ENV=production` (the `Dockerfile` sets it) or Railway's production environment, and never under `FREE_MODE` or `CI`. `on` starts a crawler on any other boot; `off` keeps it off everywhere. A local or test server crawls nothing by default |
| `INDEX_PULL_MS` | No | How often each replica pulls the seller index rows another wrote (default 30000) |
| `TEMPO_RELAY` | No | `off` settles Tempo payments in the server itself (verify, simulate, broadcast over `TEMPO_RPC_URL`) and screens every party to a per-call payment against OFAC's SDN list; unset uses Tempo's hosted relay |
| `JEV_MODEL` | No | The Jev version the judgment routes pin to (default `jev-1.14.0`); `TYPESAFE_MODEL` overrides it for the internal callers |
| `DECISION_ONE`, `GEMINI_DECISION`, `JEV_OPENROUTER` | No | `off` turns off one judgment model reached over OpenRouter (Decision-1, Gemini Decision-1, the pinned Jev version); each is on whenever `OPENROUTER_API_KEY` is set |
| `DECISION_ONE_SUCCESSOR` | No | `on` sends the Decision-1 judgment leg to its successor model, only while the cost table has that model's own rate (`vendor.decisions.decisionOneSuccessor`); unset, the current model serves. The name a buyer sends does not change. |
| `STOCK_DATA_PROVIDER` | No | The stock data provider behind `stock-history` and the packs that run it: `off` (default) or `databento`, which is active only with `DATABENTO_API_KEY` set and serves daily venue bars at least 24 hours old (not consolidated). `stock-quote` is never listed, with or without a provider. With no active provider those routes are not listed and answer 503. A new provider is one adapter file in `src/tools/` (see `src/tools/stock-provider.js`), its key and this setting |
| `CONTRACTOR_REPORT` | No | `on` offers the federal contractor report (listed, sold by card on `/reports`, served); unset (default), it is unlisted and unsold and its route answers a free 503 |
| `KALSHI_TOOLS` | No | `on` lists the tools that read the Kalshi API (`kalshi-markets`, `kalshi-event`, `kalshi-live-data`, `kalshi-weather-index`); unset (default), they are not listed and their routes answer 503 |
| `GATEWAY_NANOPAYMENTS` | No | `on` adds the Circle Gateway batched option (below). Off by default |
| `GATEWAY_NANOPAYMENT_NETWORKS` | No | Which networks carry the batched option: `arc`, `base` or both (default `arc,base`); a network must also be in the plain offer |
| `GATEWAY_WITHDRAW_ALERT_USD` | No | Gateway balance, in USD, at which `gatewayBalance` reads `withdraw` (default 25) |
| `MPP_SUB_UNCONFIRMED_ALERT_HOURS` | No | How long a wallet-billed monitor renewal may stay unconfirmed on chain before `subscriptionRenewals` reads `unconfirmed` (default 3; `0` or `off` disables) |
| `GATEWAY_PENDING_UNRESOLVED_HOURS` | No | How long a batched payment Gateway left pending may stay unresolved before `gatewayPending` raises it (default 24) |
| `GATEWAY_SETTLE_BREAKER_MAX`, `GATEWAY_SETTLE_BREAKER_WINDOW_MS`, `GATEWAY_SETTLE_BREAKER_MIN_FAIL_SHARE`, `GATEWAY_SETTLE_BREAKER_HARD_MAX`, `GATEWAY_SETTLE_BREAKER_UNKNOWN_MAX`, `GATEWAY_SETTLE_BREAKER_GLOBAL_MAX`, `GATEWAY_SETTLE_BREAKER_MULTI_NETWORK_MIN`, `GATEWAY_SETTLE_BREAKER_BURST_MAX`, `GATEWAY_SETTLE_BREAKER_AUTH_MAX`, `GATEWAY_SETTLE_BREAKER_OVERRUN_ALARM` | No | The settle-failure breaker on wallet-only routes and `/v1`: for a wallet that has never settled a payment here the count also reads its runs in flight that are not confirmed as covered by its balance, so `_HARD_MAX` holds for calls that arrive together, and `_OVERRUN_ALARM` failures (default `_MAX`) recorded for one wallet after its count already read refusing set `settleFailures` to `burst`; an address with no known payer is counted by its IPv6 /64; a wallet is refused after `_MAX` settle failures that are a verdict on its payment (default 3), or `_UNKNOWN_MAX` failures of unknown cause (default 9), inside the window (default 15 minutes) only while failures are more than `_MIN_FAIL_SHARE` of its outcomes there (default 0.5), and after `_HARD_MAX` failures (default 40) whatever its settled count; a failure on this server's side or the facilitator's is never counted against the wallet; the count is per wallet and per network for a signed EVM payer, so the 429 holds the network its failed payments named and the wallet can pay on another at once. `_GLOBAL_MAX` distinct failing `/v1` buyers (default 12) inside the window set `settleFailures` to `burst` on `/api/gateway-status` for one window and log a line, and so does one wallet whose `/v1` failures reach the refusing count on `_MULTI_NETWORK_MIN` networks (default 3) inside the window; no request is refused for the word. `_GLOBAL_MAX` distinct `/v1` buyers whose payments failed inside the window for a verdict on the payment (never an unknown cause) also hold, for one window, a wallet that has never settled a payment (none in the window and no paid sale on record) after `_BURST_MAX` such failures (default 1), and its 429 says so; failures of unknown cause keep their `_UNKNOWN_MAX` count, and a wallet that has ever paid is served as before. One signed EVM authorization whose settlement fails `_AUTH_MAX` times (default `_MAX`) for a reason that is the buyer's (a verdict on its payment; never a failure on this server's side, an unknown cause or a payment still settling) is refused on its own; a new authorization from the same wallet is served at once |
| `INFLIGHT_COVER`, `INFLIGHT_COVER_UNREAD_MAX`, `INFLIGHT_COVER_UNREAD_PAID_MAX`, `INFLIGHT_COVER_LIVE_TTL_MS`, `INFLIGHT_COVER_SHARED_WINDOW_MS`, `INFLIGHT_COVER_READ_GAP_MS`, `INFLIGHT_COVER_READS_DAILY_MAX`, `INFLIGHT_COVER_PAST_BUDGET_READS_PER_MIN`, `INFLIGHT_COVER_KEPT_AT_ONCE_MS` | No | The check that a wallet's paid calls in flight are covered by its balance together, on every paid route that is not free through proof-of-work. On routes other than the report and media routes the balance is read inside about a second and decides alone: every call it covers is started, however many, and the check sets no other limit on calls at once (a route's own limit still applies). A call is not held until another call's payment settles: a call whose balance read is slow waits up to that second for it, and a call refused while another call of the wallet is settling answers within about a second (either takes up to about 3.5 seconds when a settlement lands during the read; five seconds on the report and media routes); a call it does not cover answers 429 (`Retry-After: 30`, or the seconds left until the wallet's balance is read again when the call was judged on an earlier read, or `Retry-After: 5` while another call of the wallet is still settling and cover cannot be confirmed yet). When the balance cannot be read right now on those routes, the call is started if the last balance this server read for that wallet within the past 15 minutes, less what the wallet's payments have taken and its calls in progress hold since, covers it; otherwise, and for a wallet with no read that recent, the wallet runs up to `_UNREAD_MAX` calls at once (default 4), or `_UNREAD_PAID_MAX` (default 16) with a payment on record, and a call past that answers 429 with `Retry-After: 5`. The report and media routes are the exception: the balance read is given up to five seconds, a refusal answers `Retry-After: 30`, and while the balance cannot be read every wallet runs up to `_UNREAD_MAX` calls at once there. A Tempo pull credential in a multisig envelope is judged on its account's balance once a payment from that account under the same multisig config has settled here (the record is kept in the shared store when one is configured, else in the process); until then calls paid that way run up to `_UNREAD_MAX` at once per client address, whichever account each names. `INFLIGHT_COVER=composite` keeps the check on the report and media routes only, and the settle-failure breaker then counts no runs in flight; `INFLIGHT_COVER=off` switches the check off on every route. Neither value changes these, which are always on: a handler's answer headers are left off a refused payment, a card or Tempo pull challenge must outlive the route's run, the settle-failure breaker keys an address with no known payer by its IPv6 /64, and the breaker is consulted on the page-content routes (`extract`, `meta`, `dns`, `render`, `screenshot`, `pdf`) and the memory routes. With several containers, each run in flight is a reservation in the shared store: it counts only while the container that wrote it keeps its liveness key (`_LIVE_TTL_MS`, default 30000), and one that nobody removes ages out after `_SHARED_WINDOW_MS` (default 900000, minimum 60000). A wallet's balance reads are at least a gap apart (`_READ_GAP_MS`, default 10000, range 1000 to 10000): inside that gap a call its last read does not cover is refused on that read, with `Retry-After` set to the seconds left in the gap. Reads that reach the capped on-chain data host have a daily budget of their own (`_READS_DAILY_MAX`, by default a fifth of `HARDCAP_ALCHEMY_CALLS`, never over half of it), so paid tools keep the rest of that ceiling; past it each wallet is still read once a minute, with at most `_PAST_BUDGET_READS_PER_MIN` such reads in any minute for all wallets (default 30, per container), a call is otherwise judged as when the balance cannot be read, and a call refused for its balance answers `Retry-After` with the seconds until its wallet is read again (at most 60). A wallet's last read is judged on at once, with no new read waited for, while it is younger than `_KEPT_AT_ONCE_MS` (default 60000, range the read gap to 300000); a settled payment refreshes an older one in the background. `coverageReads` on `/api/gateway-status` carries two words: `status` reads `degraded` when a call was started or refused without a balance read made for it inside the last ten minutes, and `alert` reads `sustained` when such calls fell in three or more separate minutes of the last ten for three or more wallets (else `ok`). |
| `STELLAR_HORIZON_URL` | No | The Horizon server asked first for a Stellar payer's balance by the check in the row above (an account address, `G...`; the built-in public Horizon servers are asked after it, and a contract address, `C...`, has no balance there and is judged as a balance that cannot be read). The same server confirms a Stellar payment on the ledger after a settle that did not answer. Default: `https://horizon.stellar.org` |
| `COMPOSITE_GUARD_GLOBAL_MAX_FAILS`, `COMPOSITE_GUARD_GLOBAL_PAUSE_MS` | No | Report and media runs that spent upstream and then did not settle: at `_GLOBAL_MAX_FAILS` (default 12, each buyer counted for at most its own per-buyer limit) inside the guard window, `unsettledReports` reads `burst` on `/api/gateway-status` for `_GLOBAL_PAUSE_MS` (default 15 minutes) and a line is logged; no request is refused for it. The per-buyer block (`COMPOSITE_GUARD_MAX_FAILS` and its neighbors) is unchanged |
| `X402_UPTO_NETWORKS` | No | `all` (never includes Arc) or a CSV of CAIP-2 ids that also offer the `upto` scheme, in the order the 402 lists them; a facilitator must advertise it for that network. Arc (`eip155:5042`) offers `upto` only when the list names it explicitly. Each `upto` network past the first is charged to a route's 402 budget, so turning Arc `upto` and sponsoring on shortens about 320 listings to fit; a route that still does not fit keeps every `exact` accept and one `upto` accept, on Base (the first listed network that is not Arc) whatever the list order, and declares no gas sponsoring |
| `X402_UPTO_GAS_SPONSORING` | No | Permit2 gas sponsorship on the metered `/v1` routes that offer `upto`: `on` declares `eip2612GasSponsoring`, or a CSV names `eip2612GasSponsoring` and `erc20ApprovalGasSponsoring`; a key is declared only when the facilitator settling `upto` on every offered network advertises it. The facilitators' `/supported` answers are read at boot and again every ten minutes (`X402_UPTO_GAS_REFRESH_MS`): a key a settling facilitator stops advertising is withdrawn from the 402s and returns when it is advertised again, while a key first advertised after boot is declared from the next restart. Off by default |
| `BASE_DENIM_ACTIVATION_TIMESTAMP` | No | When Base's shorter block time takes effect (ISO time); payment windows are counted in seconds either side of it |
| `ANALYTICS_DATABASE_URL` | No | Postgres connection string for analytics; falls back to `DATABASE_URL` |
| `GLAMA_MAINTAINER_EMAIL` | No | Email returned at `/.well-known/glama.json` |
| `MPP_SECRET_KEY` | For MPP | HMAC secret binding MPP challenges; presence mounts the MPP dual-stack shim (`WWW-Authenticate: Payment` on every 402 except to the clients `MPP_OFFER_WITHHOLD_USER_AGENTS` names, `evm` method settled through your x402 facilitator). Unset = pure x402 |
| `MPP_CHALLENGE_NETWORKS` | No | `all` or a CSV of chain ids that get MPP `evm` challenges (default Base + Celo) |
| `MPP_EVM_DOMAIN_FALLBACK` | No | `off` disarms the wrong-EIP-712-domain detection. On by default: a credential signed under a different known token-domain name than the one your accepts entry advertises is refused locally with an RFC 9457 problem, and MPP challenges are withheld from that client briefly so an MPP-preferring wallet falls through to your x402 offer instead of looping. `MPP_EVM_DOMAIN_FALLBACK_TTL_MS` (30 min) and `MPP_EVM_DOMAIN_FALLBACK_MAX_RESPONSES` (5) bound the hold |
| `MPP_OFFER_WITHHOLD_USER_AGENTS` | No | Comma list of User-Agent prefixes (matched without regard to case) whose `402` carries the x402 offer alone, with no `WWW-Authenticate: Payment` challenge; the `PAYMENT-REQUIRED` header and the body are unchanged. Default `python-httpx/`; `off` offers MPP to every client. A request with `X-Payment-Offers: mpp` (or `all`), or with an `Accept-Payment` header naming an MPP method (such as `tempo/charge`), gets the MPP challenges back, and a request carrying an MPP credential is never gated. Counts on the operator view of `/api/gateway-status` |
| `TEMPO_API_KEY` | For native Tempo (relay mode) | Tempo MPP relay key (needs the `mpp:write` scope; not needed with `TEMPO_RELAY=off`); with a recipient it offers `tempo/charge` challenges settled natively on Tempo |
| `TEMPO_RECIPIENT_ADDRESS` | No | Tempo payTo (defaults to `WALLET_ADDRESS`) |
| `TEMPO_CURRENCY` | No | CSV of TIP-20 token addresses or names to offer, one challenge each in order (first = preferred; default PathUSD). Names: `usdc` (USDC.e), `pathusd` (PathUSD), `ousd` (OUSD). A stock client pays the first, so list the token most buyers hold first, for example `usdc,ousd` |
| `STRIPE_SECRET_KEY` | For card paths | Rollout switch for the human front door: `/reports` (card checkout), `/monitors` (subscriptions), `/credits` (prepaid credits) and the `Authorization: Bearer a402_…` credits gate. Unset = none of it is mounted; the `/v1` report routes still sell over x402 / MPP |
| `CREDITS_SALES` | No | `on` opens new prepaid credit sales at `/credits`. Off by default: the checkout answers 503, and existing keys keep working either way |
| `CREDITS_DIR`, `HUMAN_CHECKOUT_DIR` | No | Where the prepaid credits store and the card report store keep their files when `STATE_DATABASE_URL` is unset (default `/data/credits` and `/data/human-checkout`, or under `/tmp` without a `/data` directory); the older single-file `human-checkout.json` is read from beside the report store's directory. With `STATE_DATABASE_URL` set, the report store's directory still keeps `_pending-finals.ndjson`, the final records waiting to reach the database. A test server sets both to a directory of its own. The credits file store's key-id and email lookup index lives in each process's memory, so run one server process per `CREDITS_DIR` |
| `CREDITS_INDEXES`, `CREDITS_INDEX_DELAY_MS` | No | With `STATE_DATABASE_URL`, the prepaid credits balance page finds a balance by key id or email through two expression indexes on the `records` table, built `CONCURRENTLY` in the background `CREDITS_INDEX_DELAY_MS` (default 60000) after the store loads, by one container at a time; `CREDITS_INDEXES=off` leaves the build to an operator |
| `STRIPE_WEBHOOK_SECRET` | With Stripe | Signing secret for the Stripe webhook endpoint (subscription status, invoices, credits purchases, refunds and disputes). The webhook is verified only when set |
| `STRIPE_PROFILE_ID` | No | With `STRIPE_SECRET_KEY`, mounts cards over the MPP wire (`stripe/charge` via Shared Payment Tokens) on routes priced $0.50 or more |
| `STRIPE_AUTOMATIC_TAX` | No | `true` computes Stripe Tax on report and monitor checkouts, taken out of the tax-included price (enable Stripe Tax in the dashboard first) |
| `EMAIL_FROM` | For emails | Verified sender address; with a provider key below, report links, monitor reports and credits keys are emailed |
| `ZEPTOMAIL_TOKEN` | No | Zoho ZeptoMail send-mail token (with or without the `Zoho-enczapikey` prefix); `ZEPTOMAIL_URL` overrides the regional API base |
| `RESEND_API_KEY` | No | Resend API key, the alternative email provider (ZeptoMail wins when both are set) |
| `MONITOR_SCHEDULER` | No | `off` disarms the monitor fulfillment timer (manual operator runs still work) |

## Free mode vs paid mode

- **`FREE_MODE=true`**: every tool responds without payment. Good for development, internal deployments, or self-hosted agents that don't need metering. The PoW gate and x402 paywall are both disabled.
- **Without `FREE_MODE`**: the x402 paywall activates. Callers pay per request (USDC on Base by default; add Solana, Polygon, Arbitrum One, Stellar, Algorand and the chains below with `PAYMENT_NETWORKS`, each with its own payTo / facilitator setting) or solve a proof-of-work challenge for pure-CPU tools. You need `WALLET_ADDRESS`, a facilitator (`CDP_API_KEY_ID` + `CDP_API_KEY_SECRET`, or `FACILITATOR_URL`), and `POW_SECRET` at minimum. To also accept **USDC on Monad** (EVM chain 143), add `monad` to `PAYMENT_NETWORKS` (settles via `MONAD_FACILITATOR_URL`, default a public Monad facilitator). Avalanche C-Chain (43114) and Sei (1329) are likewise opt-in via `PAYMENT_NETWORKS` (set `PAYAI_API_KEY_ID` + `PAYAI_API_KEY_SECRET`, the keys of the facilitator that settles them). OP Mainnet (10) is opt-in via `PAYMENT_NETWORKS` plus `SOLVADOR_KEY` (the key of the facilitator that settles it; `NETWORK_PRICE_PREMIUMS`, a CAIP-2 keyed CSV such as `eip155:10=<usd>`, adds a per-chain amount to that chain's quote if your facilitator charges per settlement). To also accept **USDC on Celo** (EVM chain 42220), add `celo` to `PAYMENT_NETWORKS` and set `CELO_FACILITATOR_KEY` (a self-service key minted at [x402.celo.org](https://x402.celo.org); the facilitator's `/settle` requires it). Settles via `CELO_FACILITATOR_URL`, default the Celo-operated `api.x402.celo.org`. To accept **USDG on Robinhood Chain**, add `robinhood` to `PAYMENT_NETWORKS` and set `ROBINHOOD_FACILITATOR_URL` (one URL, or an ordered comma-separated list whose later entries are its settle fallback under `PAYMENT_SETTLE_FALLBACK=true`; `FACILITATOR_GAS_CHECK=off` and `FACILITATOR_GAS_MIN_SETTLEMENTS` tune the settlement-gas check; `ROBINHOOD_RELAYER_KEY` adds an optional settler you run yourself as the last fallback, see [[Robinhood-Chain]]). To accept **USDC on Arc** (EVM chain 5042), set `CIRCLE_FACILITATOR_API_KEY` (a Circle API key, optional): its presence is the switch, Arc then joins a multi-chain `PAYMENT_NETWORKS` list on its own, and it is offered only while Circle's facilitator `/supported` lists it. `ARC_CONTRACT_WALLETS=on` (optional, off by default) also accepts Arc payments signed by a contract wallet (ERC-1271, or ERC-6492 for one not yet deployed), verified on chain against the Arc RPC before Circle sees them; identity-bound routes (memory, attest, feedback, my-usage, receipts) still take an EOA signature only. With that key set, `CIRCLE_FACILITATOR_EVM_FALLBACK=on` (optional, off by default) also makes the same facilitator the last settle fallback on Base and Polygon under `PAYMENT_SETTLE_FALLBACK=true`: exact USDC only, tried once its `/supported` lists the chain, and only after every earlier settler refused before broadcasting. With more than one Robinhood facilitator listed, the first whose `/supported` confirms `eip155:4663` at boot settles first and the rest stay fallbacks; a listed facilitator's HTTP 200 refusal that names no transaction and no verdict about the buyer goes to the next listed one. To accept **USDC on Ink** (EVM chain 57073, native Circle USDC), add `ink` to `PAYMENT_NETWORKS` and set `INK_FACILITATOR_URL` (one URL, or an ordered comma-separated list, read exactly like `ROBINHOOD_FACILITATOR_URL`: the first whose `/supported` confirms `eip155:57073` at boot settles first, the rest are its settle fallback, and the settlement-gas check reads each one's signer). Without the URL an `ink` entry is not configured and every other chain is unaffected. Ink has no settler of your own (there is no relayer option for it) and no price floor by default (`NETWORK_PRICE_FLOORS=eip155:57073=<usd>` sets one; `NETWORK_PRICE_PREMIUMS` covers a facilitator that charges per settlement). See [[Ink (USDC)|Ink]]. If the Robinhood or Ink facilitator you settle through publishes the settlements it relays, set `FACILITATOR_PUBLIC_INDEX_CHAINS` to `robinhood`, `ink` or both (any value it does not know is ignored with a boot warning): while a listed chain is offered, /privacy, /terms, `/.well-known/x402`, llms.txt and the chain's page disclose it, naming the facilitator each chain settles through first; a listed chain that is not offered renders nothing and is named in a boot warning. Optional: `FACILITATOR_PUBLIC_INDEX_NAME` (its display name), `FACILITATOR_PUBLIC_INDEX_POLICY_URL` (its privacy policy, an https URL) and `FACILITATOR_PUBLIC_INDEX_SINCE` (YYYY-MM-DD; the legal pages print the later of their own date and this one).

**Circle Gateway batched option (optional):** set `GATEWAY_NANOPAYMENTS=on` and the 402 on Arc and Base (`GATEWAY_NANOPAYMENT_NETWORKS`) also carries a second `exact` accept whose `extra.name` is `GatewayWalletBatched`, at the same price and to the same payTo. A network is offered only while it is in the plain offer and Circle Gateway's `/v1/x402/supported` lists its batched kind at boot (fail closed: an unreadable answer drops the option and nothing else). Gateway verifies and settles these payments off chain, keyless, and credits them to your Gateway balance, not to your wallet on chain: sales are booked with wire `gateway-batched` and Gateway's transfer id as their tx, and `/revenue` counts them from the sales ledger under that label. A payment Gateway leaves pending is answered `402` with `Retry-After`, kept in a pending book, and served on the buyer's resend of the same payment once Gateway confirms it; a resolver reads Gateway's record for each one every ten minutes and books one that settled and was never served as owed. Move the balance on chain with `node scripts/gateway-withdraw.js` (human-run, `GATEWAY_SELLER_KEY` in that shell only, never a server variable): it is a dry run that prints the plan unless you pass `--execute`, takes `--from arc|base` for the source domain (required with `--amount`), `--to`, `--recipient` (default your own address; another address must be one of your own wallets, `WALLET_ADDRESS` or `OUR_WALLETS`, unless you pass `--allow-external-recipient`, and the dry run says which; set `OUR_WALLETS` to your own comma-separated list, since unset it reads the hosted service's list) and `--max-fee`, and mints on the destination chain. The withdrawal's mint is not counted as revenue again. Status words on `/api/gateway-status`: `gatewayBalance` (`off`, `unknown`, `ok`, or `withdraw` once the balance reaches `GATEWAY_WITHDRAW_ALERT_USD`; the heartbeat and the status Worker open one issue on `withdraw` and close it on `ok` or `off`), `gatewayPending` (`off`, `ok`, `pending`, `near_capacity`, `full`, or `unresolved` for a payment pending past `GATEWAY_PENDING_UNRESOLVED_HOURS`) and, for every rail, `buyerRefusals` (`refusing` for a while after the settle breaker refused a wallet that had settled a call inside its window, `ok` otherwise; `BUYER_REFUSAL_WINDOW_MS`), `lateSettlements` (`ok`, `near_capacity`, `full`, or `unresolved` while a settlement whose outcome was not known when the call was answered waits for an operator or could not be recorded) and `replayStore` (`ok`, or `pending` while a settled payment's consumed mark waits to reach the shared store). Words only; the figures are on the operator endpoints.

**MPP on the same 402:** set `MPP_SECRET_KEY` and every paid route also answers `WWW-Authenticate: Payment` (the `evm` method settles through your existing facilitator); add `TEMPO_API_KEY` for native Tempo settlement. **Cards:** `STRIPE_SECRET_KEY` (+ `STRIPE_WEBHOOK_SECRET`) mounts the report checkout, monitors and prepaid credits; `STRIPE_PROFILE_ID` adds cards over MPP. **Email:** `EMAIL_FROM` plus `ZEPTOMAIL_TOKEN` or `RESEND_API_KEY`; without them the card pages still work and the report link is shown on the page.

See [[Paying with x402]], [[Paying with MPP]], [[Paying with Compute]] and [[Reports and Monitors|Reports-and-Monitors]] for the buyer-side flows.

**Data source terms travel with the server.** The holiday tools read Nager.Date, used by the hosted service under a sponsorship it holds; a commercial self-host needs its own sponsorship. Read each source's terms before you sell its answers.

## Optional infrastructure

### Redis (response caching)

Set `REDIS_URL` to enable response caching for eligible routes. The server defines a `CACHEABLE_ROUTES` set internally: deterministic, read-only tools whose output can be safely replayed. Cache is env-gated: no `REDIS_URL`, no caching, no behavior change.

### Postgres (analytics)

Set `ANALYTICS_DATABASE_URL` (or `DATABASE_URL`) to enable call-level analytics tracking. This records per-tool call counts, latency, and error rates. Also env-gated: without the variable, analytics is a silent no-op.

### State database (Postgres) or SQLite (built-in)

Set `STATE_DATABASE_URL` to a Postgres connection string to keep the server's state (documents, records, logs, memory namespaces, PoW replay, and the leases every scheduled loop runs under) in a `state` schema (`STATE_DB_SCHEMA` renames it). This is what lets two containers overlap during a deploy, and it is how the hosted instance runs. The file stores are imported once on first boot with it set.


Without `STATE_DATABASE_URL`, stats, memory namespaces, and PoW replay protection use SQLite (better-sqlite3, WAL mode) stored in `/data`, and the other stores are files there. This works out of the box with no configuration: just ensure the `/data` directory is writable and persistent across deploys.

## Health checks

- **`GET /health`**: returns `200` and a deliberately small public body: `{ ok, meta: { toolCount, build } }`. Process uptime and the operating-mode/feature flags are **operator-only** and appear only on the token-authenticated response. Use this path as your load-balancer or container health probe.
- **CI heartbeat**: the repo's `heartbeat.yml` workflow probes the hosted instance every 15 minutes and auto-opens a GitHub issue on failure. You can adapt the same workflow for your own deployment.

## Verifying your deployment

```bash
# Smoke test: every tool should answer its own documented example
FREE_MODE=true PORT=3000 node src/server.js &
TARGET_URL=http://localhost:3000 node scripts/test-all.js
```

## See also

- [[Getting Started]]: your first call in 60 seconds
- [[Architecture]]: how the server, paywall, and facilitators fit together
- [[Security Model]]: SSRF defense, PoW scoping, wallet-only tools
- [[Operations]]: CI pipeline, heartbeat watchdog, deploys
- [[Configuration]], [[Troubleshooting]] and [[Upgrading]]
- Per rail: [[Solana]], [[Stellar]], [[Algorand]], [[Tempo]], [[Card Payments|Card-Payments]], [[Credits]]

## Optional: charge per call with x402

The same server can require payment per call - useful if you host a public
instance. Payments are the default posture: a bare `npm start` **fails closed**,
exiting unless `WALLET_ADDRESS` is set - running without payments is the
explicit opt-in (`FREE_MODE=true npm start`). To charge, set `WALLET_ADDRESS`
+ CDP facilitator keys (free at [portal.cdp.coinbase.com](https://portal.cdp.coinbase.com))
and agents pay in USDC on Base (or Solana, Polygon, Arbitrum One, Monad, Celo, Avalanche C-Chain, Sei, OP Mainnet, Arc, Ink, Stellar,
Algorand - or USDG on Robinhood Chain via `PAYMENT_NETWORKS=…,robinhood` +
`ROBINHOOD_FACILITATOR_URL`) via standard x402 clients:

Every 402 is valid under `@x402/core`'s own schemas (at most five tags, CI-checked
on all routes) and carries a typed output schema twice: in the `bazaar` discovery
extension and as `accepts[0].outputSchema` on the first accept, so a client that
reads the spec's field sees the response shape before paying.

Optional: `GATEWAY_NANOPAYMENTS=on` adds a Circle Gateway batched accept on Arc
and Base beside the plain one (same price, same payTo; buyers who deposited
USDC into Gateway sign per call with no gas, and Gateway settles off chain into
your Gateway balance, withdrawn with `scripts/gateway-withdraw.js`). Off by
default; see the wiki's Self-Hosting page. Buyers pay it from `agent402-client`
with the `gateway` option ([wiki: Circle Gateway](https://github.com/MikeyPetrillo/Agent402/wiki/Circle-Gateway)).

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("https://agent402.tools/api/extract", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://agent402.tools/guides/x402-in-5-minutes" }),
});
```

**MPP dual-stack.** The paywall also speaks MPP (Machine Payments Protocol -
the IETF-track `Payment` HTTP auth scheme from [tempoxyz/mpp](https://github.com/tempoxyz/mpp)):
the same 402 carries a `WWW-Authenticate: Payment` challenge, `Authorization:
Payment` credentials settle, and settled responses return a `Payment-Receipt`.
MPP has two methods here: `evm` settles identically to x402 (EIP-3009 USDC,
same facilitator, same price); `tempo` settles natively via
[Tempo](https://tempo.com)'s own relay (TIP-1034/TIP-20, no x402 facilitator
involved) - a genuinely separate settlement path, set `TEMPO_API_KEY` to
enable it. An [`mppx`](https://www.npmjs.com/package/mppx) client works out
of the box for either method; set `MPP_SECRET_KEY` to enable the shim on your
own instance. Same URL either way - the buyer's client picks the dialect.

Agents without a wallet still use every pure-CPU tool by solving a single-use
sha256 proof-of-work (a fraction of a second on a laptop; the MCP servers do it automatically). Details:
[wiki: Paying with x402](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-x402)
· [Paying with MPP](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-MPP)
· [Paying with Compute](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-Compute).
