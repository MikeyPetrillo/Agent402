# Tool Catalog

> **Payment wires:** every paid endpoint accepts **x402** and **MPP** (Machine Payments Protocol) on the same 402 - see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

**500+ endpoints, 80+ of them multi-tool [[Skill Packs|Skill-Packs]].** Most tools are deterministic code with full input/output schemas; the model-backed ones (the `/v1` model gateway and judgment routes, the report products, and the media, speech, embedding and `answer` tools) carry `modelBacked: true` in `/api/pricing` and are priced as such. Discover them machine-readably (don't hardcode this page):

- [`/api/find?q={task}`](https://agent402.tools/api/find?q=extract%20article) - **resolve a task description to the right tool** (route, price, schema, ready example) in one call, so an agent skips the token-heavy "search to find a tool" step. Also the `catalog.find` MCP tool on the connector.
- [`/api/pricing`](https://agent402.tools/api/pricing) - slug, route, price, category, description for everything
- [`/openapi.json`](https://agent402.tools/openapi.json) - OpenAPI 3.1 with schemas
- [`/tools`](https://agent402.tools/tools) - human-readable docs, one page per tool with a working example
- x402 Bazaar discovery extension - every 402 response self-describes

## The headline tools

These exist because an agent mid-task cannot give itself a browser, a paid search index, or a disk. Most are wallet-only; the API-kit and image-transform rows are pure-CPU and also payable with proof-of-work:

| Tool | Price | What it does |
|---|---|---|
| `search` | $0.01 | Live web search over a paid index, no signup: the wallet is the credential |
| `search-lite` | $0.008 | A quick sample of the same web search: up to 5 results (title, URL, snippet), no freshness filter |
| `answer` | $0.08 | Web answer with inline citations: a one-call "ask the web" the model couldn't reach otherwise |
| `render` | $0.003 | Real headless Chromium, JavaScript executed, when the page needs it - reads SPAs that `extract` can't |
| `screenshot` | $0.002 | PNG of any public page (viewport or full-page) |
| `extract` | $0.001 | Main-article extraction → clean markdown (title, byline, word count) |
| `pdf-info`, `pdf-rotate`, `pdf-extract-pages`, `pdf-merge`, `images-to-pdf`, `pdf`, `pdf-to-markdown` | $0.001–$0.004 | Read and manipulate PDFs |
| `xlsx-create`, `docx-create`, `pptx-create` | $0.003 | Build a real Excel workbook, Word document or PowerPoint deck in one call from rows, markdown or slide outlines; the file comes back as base64, every spreadsheet cell is a literal value (never a formula), and nothing is fetched |
| `media-info`, `audio-convert`, `audio-normalize` | $0.002–$0.02 | Real ffmpeg: probe, transcode to mp3, EBU R128 loudness normalize |
| `memory-*` (11 tools) | $0.001–$0.003 | Durable wallet-keyed state + cross-wallet coordination. See [[Memory and Coordination]] |
| `x402-quote`, `x402-verify`, `usdc-balance`, `tx-status`, `gas-estimate`, `transfer-authorization`, `ens-resolve` | $0.001–$0.004 | **Non-custodial x402 payment toolkit** - decode 402 quotes, verify settlements, read balances/gas/tx, build EIP-3009 authorizations, resolve ENS. Multi-chain: Base, Polygon, Arbitrum One, OP Mainnet, Ethereum, Celo, Avalanche C-Chain, Sei, Arc (authorizations also on Monad). See [[Payments and x402]] |
| `dns`, `meta`, `robots-check`, `email-validate`, `ip-info`, `http-check`, `tls-cert`, `sitemap`, `whois`, `domain-availability` | $0.001–$0.002 | Network truth: metadata, DNS, TLS, liveness, whether a domain name is registered |
| `block-number`, `chain-info`, `block-info`, `contract-code`, `erc721-owner`, `event-logs` | $0.001–$0.003 | **Chain reads**: head block and chain metadata, a block by number/hash, deployed bytecode at an address, ERC-721 `ownerOf`, and decoded `eth_getLogs` event queries on Base. Read primitives an agent can call without running a node or holding an RPC key |
| `openapi-extract`, `openapi-to-curl`, `openapi-mock-response`, `openapi-search`, `openapi-validate-payload`, `openapi-resolve-refs`, `openapi-security-summary`, `openapi-required-params`, `openapi-diff`, `openapi-lint`, `openapi-redact` | $0.001–$0.002 | **API-kit** - work an OpenAPI 3.x / Swagger 2.x spec end-to-end: find the right operation, see its effective auth, know the minimum inputs, build a runnable curl, mock a response, validate a payload, diff two versions, score agent-readiness, shrink for LLM context, inline `$ref`s |
| `fx-rate`, `gov-data`, `weather-forecast`, `weather-alerts`, `earthquakes`, `barcode-lookup` | $0.001–$0.005 | Live keyless data: ECB currency rates, data.gov datasets, NWS weather, USGS quakes, product barcode lookup |
| `weather-current`, `weather-daily`, `weather-hourly`, `weather-history`, `weather-air-quality`, `place-lookup`, `weather-window`, `weather-thresholds` | $0.001–$0.004 | **Global weather** by coordinates or place name: current, daily and hourly forecasts, history from 1940, air quality, place-name lookup, the hours that meet your limits, and rule checks against the forecast |
| `weather-probability`, `weather-market-brackets`, `weather-market-board` | $0.01–$0.10 | **Ensemble probabilities**: the share of up to 82 forecast members that meet a threshold or land in each bracket you send, one place or many cities; a market price you send is shown beside it as sent, with no rating |
| `sun-times`, `heat-index-calc`, `aqi-calc`, `degree-days-calc`, `wmo-weather-code` | $0.001 | **Weather calculators** (free tier): sun times, heat index and wind chill, US EPA AQI, degree days, WMO code labels |
| `crypto-trending`, `crypto-global`, `crypto-price`, `crypto-market`, `crypto-history` | $0.001–$0.015 | **crypto-kit**: a coin's price checked against a second source, a ranked market board (shares, turnover, move bands, percentiles), look-back statistics computed from a coin's history (return, volatility, drawdown; no price series), an attention board of trending coins, and whole-market dominance and breadth. Computed answers, not a price feed. Multi-coin in one call |
| `treasury-*`, `us-macro-series`, `cpi-yoy`, `fed-funds`, `sahm-rule`, `yield-curve-spread`, `world-bank-*` | $0.001–$0.005 | **macro-kit**: official macro time series from the agencies that publish them (`us-macro-series` serves 90 common series IDs from BLS, BEA, the Treasury, the Federal Reserve Board and the New York Fed), the US Treasury, and the World Bank |
| `edgar-company-lookup`, `edgar-filings`, `edgar-company-concept`, `edgar-company-facts`, `edgar-xbrl-frame`, `edgar-insider-trades`, `edgar-13f-holdings`, `edgar-recent-ipos`, `edgar-search` | $0.001–$0.005 | **edgar-kit**, SEC EDGAR: ticker→CIK, filings, XBRL company facts and concepts, cross-company XBRL frames, insider Form 4, 13F holdings, recent IPOs, full-text search |
| `image-resize`, `image-convert`, `image-thumbnail`, `barcode-decode` | $0.001–$0.003 | Pure-CPU image transforms + barcode/QR decode (jimp / zxing) |

## Crypto derivatives, DeFi and Solana intel

Market structure an agent can read directly, as deterministic reads at per-call prices (the caller holds no API key for any of them). Every one is on the same x402 / MPP 402 as the rest of the catalog.

| Tools | Price | What you get |
|---|---|---|
| `perp-funding-screener`, `perp-open-interest`, `perp-orderbook`, `perp-markets`, `perp-funding`, `perp-basis`, `perp-klines` | $0.001 to $0.003 | Live perpetuals: every listed market with mark and oracle price, funding now and hourly history, the funding screener across the whole book, premium and predicted funding, open interest, OHLCV candles and order-book depth |
| `lending-rates` | $0.005 | Aave v3 and Compound v3 supply and borrow rates for the major assets on Ethereum, Base, Arbitrum One, OP Mainnet or Polygon, read from the lending contracts at the latest block, with the gap between the two protocols per asset |
| `funding-screener`, `stablecoin-depeg-watch`, `exchange-spread` | $0.005 | Computed market answers: one coin's perpetual funding and basis across every listed venue with dispersion and annualized carry; every USD stablecoin above a size floor with its deviation now, over 24 hours and over 7 days; each venue's deviation from one coin's cross-venue median price |
| `defi-screener`, `dex-volume-board`, `dex-pool-health`, `chain-board` | $0.005 | DeFi screens: the DeFi category ranked by cap share, turnover, momentum and drawdown; a network's DEXes by share of top-pool volume; one pool's 0-100 health score, liquidity tier, churn, trade-size shape and wallet mix with a price-impact estimate; chains ranked by native asset |
| `sol-token-pairs`, `sol-token-search`, `sol-trending`, `sol-price` | $0.001 to $0.003 | Solana token markets: pairs, search, trending mints and live prices |
| `crypto-indicators`, `crypto-market-pulse` | $0.002 to $0.004 | Market context: technical indicators computed here from candles (RSI, MACD, EMA, SMA, Bollinger, ATR, VWAP), and a one-call breadth snapshot across every listed perp |
| `coin-price-by-contract`, `coin-profile`, `coin-history`, `coin-ohlc`, `coin-market-chart-range`, `coin-categories`, `global-defi`, `exchanges`, `exchange-tickers`, `exchange-rates`, `coin-search` | $0.003 to $0.008 | Broad market coverage, computed here: a coin's market position, a sector rotation board, venue concentration and market-quality boards, market-implied fiat crosses checked against reference rates, and a checked price by token **contract address** on a named chain when an agent holds an address and no coin id. `coin-history`, `coin-ohlc` and `coin-market-chart-range` answer statistics computed from a coin's history (since a date, over candles, over any window) and never the series |
| `rwa-markets`, `rwa-asset`, `rwa-issuer` | $0.006 | Tokenized real-world assets (tokenized stocks, ETFs and commodities), computed here: a board of shares, turnover, move bands, net issuance and a commodity's premium to its spot reference, one asset's market block, and an issuer's turnover, platform mix and token contracts. Find an asset by name with `q`, an issuer by `name` |
| `asset-transfers`, `token-balances`, `token-allowance`, `tx-receipt`, `block-receipts`, `token-price-history` | $0.001 to $0.005 | Indexed chain reads across the major EVM chains: a filtered transfer log, balances for named contracts, an ERC-20 allowance, a decoded receipt and a whole block summarized; `token-price-history` answers look-back statistics computed from a token's price history, not the prices |
| `site-map`, `site-crawl` | $0.005, $0.02 | Whole-site structure on demand: enumerate a site's URLs from robots.txt, its sitemaps and internal links, then crawl breadth-first to clean markdown under hard page, depth and time budgets |
| `page-change` | $0.004 | Page change detection with nothing stored here: one fetch, the visible text normalized and fingerprinted (sha256) with the origin's ETag and Last-Modified; send the previous fingerprint back for changed true or false, the previous text for a line diff with a similarity score; a CSS selector narrows the region and ignore patterns drop timestamps and counters |
| `email-guard` | $0.001 | Email triage signals for agents that read mail: one raw RFC 5322 message (multipart, base64 and quoted-printable decoded) or its parts in; hidden HTML text, invisible and TAG-encoded characters, sentences in only the text or only the HTML part, anchor text naming a host other than the href, javascript: and data: links, Reply-To and display-name domain signals, and sentences phrased as instructions to an assistant, each with evidence and an offset, no score |

## Images and video (flat per call)

Generation priced per picture or per clip rather than per token, on the OpenAI wire, so the cost of a call is known before it is made. Point any OpenAI SDK at base_url `https://agent402.tools/v1`. A prompt the provider's content filter stops answers 422 with reason content_filtered, on the image routes and the video route alike.

| Endpoint | Price | What you get |
|---|---|---|
| `POST /v1/images/fast` | $0.02 | Budget text-to-image, about two seconds a picture, inline base64 out |
| `POST /v1/images/pro` | $0.05 | Higher-fidelity text-to-image, one picture a call |
| `POST /v1/images/generations` | $0.08 | The flagship image route |
| `POST /v1/videos/generations` | $0.25 | One silent 4-second 720p clip, MP4 inline base64, 16:9 or 9:16. A failed or timed-out generation is not charged on x402; a clip the provider's content filter may have stopped answers 422 with reason content_filtered; a wallet payer collects a timed-out clip by sending the same request again unchanged within the window the 504 names |
| `POST /api/image-animate` | $0.25 | Image to video (model-backed): a PNG or JPEG as base64, a data: URL or an https URL, plus a motion prompt, in; one silent 4-second 720p clip that opens on the picture out, MP4 inline base64, 16:9 or 9:16. A failed or timed-out generation is not charged on x402; a request the provider's content filter stops answers 422 with reason content_filtered |

Some calls are paid before they run; a failed one can be retried free with the same payment, or is refunded.

## Health and safety data (openFDA)

- `GET /api/drug-label` ($0.004): a drug's FDA label by `name` or NDC.
- `GET /api/drug-ndc` ($0.004): NDC directory entries by `ndc` or name.
- `GET /api/device-510k` ($0.004): 510(k) device clearances by applicant, product code, K number or device name.
- `GET /api/device-adverse-events` ($0.004): device adverse event reports (MAUDE).
- `GET /api/drug-recalls` and `GET /api/device-recalls` ($0.004 each), and `GET /api/drug-adverse-events` at $0.001 a call.

## Report products (outcome-priced, same 402)

When the job is a whole report rather than a call, the `/v1` report routes sell one finished, cited report per payment - `POST /v1/research` ($0.60, pro $0.85, max $1.10), `/v1/research/market-brief` ($0.85), `/v1/dossier` ($0.85, max $1.10), `/v1/ticker-pack` ($2.00), `/v1/fund` ($0.60, max $0.85), `/v1/filing-report` ($0.85), `/v1/domain-audit` ($0.60, pro $0.85), `/v1/recall-report` ($0.60), `/v1/insider-report` ($0.60), `/v1/token-brief` ($0.60), `/v1/token-risk` ($0.60, pro $0.85), `/v1/linkedin-article` ($1.10, a publish-ready article package with images at LinkedIn's sizes), and the deterministic `/v1/ipo-report` digest ($0.05). Same x402 / MPP 402 as every other route (a prepaid credits key also pays); people buy the same reports by card at `/reports` for $2 to $5, a price that includes payment processing. Inputs, cadences and the $5/month monitors are on [[Reports and Monitors|Reports-and-Monitors]].

## The long tail (pure-CPU, also payable with compute)

150+ utilities at mostly **$0.001**: hashing/HMAC, base58/base32/base64, JWT decode+verify, UUIDs, CRC32, morse, HTML entities, `token-count` (exact OpenAI BPE), `text-chunk` (RAG), `json-validate` (JSON Schema), `jsonl`, text stats/dedupe/sort/truncate/diff (Levenshtein), JSON/CSV/YAML conversion and querying, date math and cron calculators, validators (email syntax, IP, IBAN-style checksums…), math/stats, QR codes, and **`unit-convert`** - one parametric endpoint (`POST /api/unit-convert` with `{value, from, to}`) covering every unit pair across length, mass, volume, area, speed, time, data, pressure, energy, power, angle, frequency, temperature.

`unit-convert` accepts the other spelling of a unit (plural or singular, British spellings, spaces or underscores, the `statute-` prefix); an unknown unit is still a 400.

`judge` and `decisions` ($0.001 each, listed when the judgment upstream is configured) are model-backed, wallet-only typed judgments: a choice from your named options, a position on levels you describe, or a yes/no as a probability. The image, locate and long-document preview routes are on [[LLM Gateway|LLM-Gateway]].

`loop-gate` ($0.001, wallet-only) is the same judgment shaped for an agent's loop: send the goal, the iteration that just finished, and optionally a budget, a cap on iterations, the earlier iterations and constraints; get back `continue`, `stop` or `escalate` with a reason, a confidence and the checks behind it (goal met, budget exceeded, iterations exhausted, repeating, stuck, constraint breached) plus a typed next step. The budget and iteration checks are decided in code before any model call, at the same price; a repeated output and three near-identical outputs in a row are found lexically first; the rest is model-backed.

Why would an agent pay $0.001 instead of writing the code? Because writing, testing, and debugging a CSV parser mid-task burns 10–100× that in tokens - and some sandboxes can't execute code at all.

## Signed SQL check results (`sql-guard` + `sql-cert-verify`)

Two tools that make "an agent is about to run this SQL against production" a checkable gate rather than a hope:

| Tool | Price | What it does |
|---|---|---|
| `POST /api/sql-guard` | $0.004 | Reviews one SQL statement against a fixed, published risk catalog and returns a verdict (`pass` / `warn` / `block`) with the risks named (unbounded `UPDATE`/`DELETE`, tautological `WHERE`, `DROP`, `TRUNCATE`, `DROP COLUMN`, statement stacking, `COPY … FROM PROGRAM`, `GRANT`/role changes, `session_replication_role` and trigger/constraint bypass, writes to `pg_catalog`). On `pass` it also returns an **Ed25519-signed check result** (the `certificate` field) binding that verdict to the SHA-256 of the exact statement. |
| `POST /api/sql-cert-verify` | $0.001 | The gate your database layer calls **before** it obeys the agent. Checks the signature, the result's version, the expiry, and that the statement's SHA-256 matches the one signed. Returns `{valid, reason, payload}` and never throws on a malformed token, so the executor always gets one uniform answer. Pass `publicKey` to verify a result signed by another deployment. |

Three design points worth knowing:

- **The signed result binds a hash, not a statement.** An edited statement, even by one character, no longer matches, so a signed result can't be re-pointed at different SQL.
- **Literals and comments are scrubbed before analysis**, so the word `DROP` inside a string is never a false alarm.
- **Signing is env-gated.** `SQL_CERT_SIGNING_KEY` (a PKCS8 PEM) is the signing identity. Unset, `sql-guard` still returns full verdicts and says plainly that it cannot sign them. It never returns an unsigned object shaped like a signed result. Rotating the key invalidates outstanding signed results, which live 5 minutes by default.

**Honest scope:** this is a *lexical* guard over a published catalog. It catches the shapes that destroy production data. It is not a SQL parser and cannot know that a `WHERE` clause names the wrong tenant.

## Quality guarantees

- Every endpoint CI can call without a third-party key is re-tested **against its own documented example** before any deploy reaches production. The metered ones (LLM tiers, search, report products) are kept out of those sweeps so CI never spends upstream; their input probes run in CI instead.
- Tools that can't be served honestly get removed rather than left to take money and 502.
- Input errors are structured: a 4xx naming the invalid field and the expected shape.
