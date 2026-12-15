# Reports and Monitors

> **Payment wires:** every paid endpoint accepts **x402** and **MPP** (Machine Payments Protocol) on the same 402; see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Beside the 500+ per-call tools, Agent402 sells **outcome-priced report products** (one payment, one finished report) and **monthly monitors** that re-run a report when something changes. The same report endpoint serves two front doors:

- **Agents** call the `/v1/...` route directly and pay on the 402: USDC over x402 or MPP.
- **People** buy the same report by card at [`/reports`](https://agent402.tools/reports) or subscribe to a monitor at [`/monitors`](https://agent402.tools/monitors).

A prepaid credits key also pays the agent routes (see "Credits keys" below).

All of it is optional and env-gated on a self-hosted instance (see [[Self-Hosting]]); without the Stripe keys the `/v1` report routes still sell over x402 / MPP, and the card pages simply are not mounted.

## Report products (agent path)

Each report is a `POST` with a JSON body; the price is the whole outcome, not a per-call meter. A report takes up to three minutes: send the paid call with `Prefer: respond-async` to get a job link at once and collect the report from it (see [[API-Reference]], Async jobs), or send `Prefer: wait=<maxSeconds>` and keep the connection open that long. A paid call with neither header is answered `400` before any payment is taken. Either way an x402 or MPP evm payment settles only on a delivered report. The evidence stage is deterministic (live web search, SEC EDGAR, openFDA, DNS/TLS probes, on-chain reads), and the synthesis stage writes a cited report that is checked against the evidence it was given; the IPO digest has no synthesis stage at all. Every model-written report's JSON also carries a `grounding` object: `verdict` (`ok`, `unsupported_numbers` or `unchecked`), how many figures were checked, and up to 25 figures the check could not trace to that evidence, each quoted in context. A total of one column over consecutive rows of the evidence, a figure written in millions, billions or thousands that a statement table headed in that unit holds as written, a share of a total the evidence states and the rest of a count it writes as "20 of 91" are traced and counted in `derivedSupported`; any other figure the report derived (a ratio or a difference) or took from general knowledge can be listed, so read the list as figures to verify, not as errors. The check reads figures only, not names, dates or wording. A run that cannot gather enough evidence fails with an error instead of shipping a thin report, and because settlement happens **after** the handler, an error is not charged on x402 (see [[Architecture]]). Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

| Route | Price | Input | What you get |
|---|---|---|---|
| `POST /v1/research` | $0.60 | `{ query, focus?, recency?, format? }` | Deep research report: sub-questions planned, multiple live web searches, sources reranked, a ~1,500-word report with inline `[n]` citations and a source list |
| `POST /v1/research/pro` | $0.85 | same | Deeper tier: more sub-questions and searches, wider source set, ~2,200 words |
| `POST /v1/research/max` | $1.10 | same | Exhaustive tier, ~2,800 words |
| `POST /v1/research/market-brief` | $0.85 | `{ query }` | Market / competitor brief on a category or company, same pipeline with a competitor focus |
| `POST /v1/dossier` | $0.85 | `{ ticker, focus?, format? }` | Company due-diligence dossier: SEC EDGAR filings (10-K / 10-Q / 8-K), Form 4 filing metadata and grounded web research, ~2,400 words |
| `POST /v1/dossier/max` | $1.10 | same | More filings, a full year of Form 4 activity, wider research, ~2,800 words with a full source table |
| `POST /v1/ticker-pack` | $2.00 | `{ ticker }` | One ticker, three reports in one run: the dossier, the insider flow and the 13F holders behind it |
| `POST /v1/fund` | $0.60 | `{ manager \| cik \| ticker, format? }` | 13F portfolio report: what the manager holds and what they bought, added, trimmed and exited last quarter, diffed from their two most recent 13F-HR filings, with a holdings appendix |
| `POST /v1/fund/max` | $0.85 | same | Full holdings table, wider change analysis, longer report |
| `POST /v1/filing-report` | $0.85 | `{ ticker \| cik, form? }` | The latest SEC filing read end to end and reported with the facts that moved, with a filing appendix |
| `POST /v1/domain-audit` | $0.60 | `{ domain, format? }` | Graded domain security and email-deliverability audit: SPF, DMARC, DKIM, MX, security headers, TLS, each from a live probe, with a letter grade and a prioritized fix list |
| `POST /v1/domain-audit/pro` | $0.85 | same | Plus attack surface from Certificate Transparency logs, detected tech stack and registration data |
| `POST /v1/recall-report` | $0.60 | `{ query, scope? }` | FDA recall report across the drug, food and device enforcement feeds (openFDA): firm, class, status, reason, distribution, date, with a records appendix |
| `POST /v1/insider-report` | $0.60 | `{ ticker \| cik, days? }` | Insider flow: every Form 4 in the window with the transactions parsed from the filings, open-market buys and sells separated from awards, exercises and withholding, per insider and net |
| `POST /v1/token-brief` | $0.60 | `{ mint }` | On a server that sets `RUGCHECK_TOOLS=on`: Solana token on-chain facts: authorities, liquidity, holder concentration, pairs and market context from live on-chain and market probes, each named fact with its value. Facts only, never a verdict on the token and not investment advice; a brief that judges the token is withheld; available while its data source answers (on a server that sets `RUGCHECK_TOOLS=on`) |
| `POST /v1/token-risk` | $0.60 | `{ address, chain, format? }` | Token and contract risk report from on-chain facts: source verification, holder concentration (pools and contracts told apart from wallets), supply and market context. Facts only, never a verdict on the token and not investment advice; a report that judges the token is withheld |
| `POST /v1/token-risk/pro` | $0.85 | same | Plus a deterministic static-pattern scan of the verified source and a web reputation check |
| `POST /v1/linkedin-article` | $1.10 | `{ topic, angle?, audience?, tone?, author?, cta?, length?, images?, hashtags? }` | Professional article package, ready to publish, formatted for posting on LinkedIn (not affiliated with LinkedIn): grounded web research with cited sources, three headline options, a hook-first body under subheads with facts linked to their sources, key takeaways, a companion post with hashtags, and generated images delivered in the sizes LinkedIn uses (article cover 1920x1080, link-share 1200x627, feed square and portrait, in-article 16:9). It delivers the package; it never posts |
| `POST /v1/ipo-report` | $0.05 | `{ days?, keyword? }` | Deterministic IPO pipeline digest: 424B4 final prospectuses and S-1 / F-1 registrations on SEC EDGAR in the window, each filer classified (IPO, follow-on, SPAC) from its own EDGAR history, optional keyword filter on the filer's name. No synthesis, filing facts only |

Every report route is wallet-only (no proof-of-work tier) and is listed in [`/api/pricing`](https://agent402.tools/api/pricing), `/openapi.json` and on its own `/tools/{slug}` page with a sample output. They are not cached: each call is a fresh run.

One more report sits behind a server switch: with `CONTRACTOR_REPORT=on` a server also lists the model-backed federal contractor report (slug `contractor-report`, input `{ recipient, match? }`: a company name or its 12-character UEI, written from USAspending.gov award records). A name that fits several organizations and none exactly is answered with the candidates and their UEIs before any report is written; `"match": "any"` reports on every match. Without the switch the report is not listed or sold and its route answers a free 503; `/api/pricing` on the server you call shows whether it is offered and at what price.

The site climate risk report is written by code from Open-Meteo data, with no language model: the agent tool `climate-risk-report` takes a place name or `lat`/`lon` and answers the past 12 months against the 1991-2020 normal with degree days, the river flood outlook and the 2041-2050 climate model projection.

```bash
# Unpaid, this answers the 402 quote; any x402 or MPP client pays it the same
# way it pays a $0.001 tool, then retries the same request.
curl -i -X POST https://agent402.tools/v1/domain-audit \
  -H 'Content-Type: application/json' \
  -d '{"domain":"example.com"}'
```

Over the MCP connector, `catalog.find` resolves a task like "audit example.com's email security" to the report slug and `catalog.call` runs it; the hosted connector can be paid right in the call (see [[MCP Connector]]). A report runs long, so on the connector it is paid over MPP, where the run comes back as an MCP task to poll; an x402 client pays a report on its HTTP route with `Prefer: respond-async`.

## Reports for people (`/reports`)

[`/reports`](https://agent402.tools/reports) sells the same products by card through Stripe Checkout: pick a product, type the input (a question, a ticker, a fund, a domain, a recall term, an article topic), pay, and the report renders at a private link `/r/<session>` (also emailed when the instance has email configured).

The card price is derived from the agent price: **$2** for the base tier (research, fund report, domain audit, recall report, insider report; the token brief too, on a server that sets `RUGCHECK_TOOLS=on`), **$3** for the pro tier (research pro, market brief, dossier, fund report deep, domain audit pro, filing report), **$4** for the max tier (research max, dossier max, professional article) and **$5** for the ticker pack.

The card price includes payment processing. An agent paying per call over x402 or MPP pays the lower tool price in the table above for the same report. The token-risk and IPO reports are agent-facing routes and are not on the card page.

Guarantees enforced in code rather than promised in copy:

- No report is generated without a Stripe-verified paid session, and a session generates **once** (reloading the page re-serves the same report).
- A run that fails is **refunded automatically**; a refund that could not be issued is recorded as owed and retried, never reported as done.
- Report pages are private links (`noindex`, no listing anywhere); the link is the bearer.

## Monitors (`/monitors`, $5 per month each)

A monitor is a Stripe subscription that keeps one report fresh for one target. The scheduler (`src/monitor-scheduler.js`) does a cheap, free check on a cadence and spends a full paid run only when the cadence says so or something actually changed, then emails a durable report link (`/m/<id>`).

| Monitor | Target | Cadence |
|---|---|---|
| Domain security monitor (`domain-monitor`) | a domain | Welcome audit on first sight; a free daily re-probe of the same checks the paid audit grades; a full re-audit and alert email on a change (grade, SPF/DMARC/DKIM/MX, header set), when the certificate is inside 14 days of expiry (once per certificate), or every 30 days |
| Fund 13F watch (`fund-monitor`) | a fund name, ticker or CIK | Daily check of the manager's latest 13F-HR accession on EDGAR; a full holdings + changes report only when a new filing lands |
| FDA recall watch (`recall-monitor`) | a drug, food, brand or device | Daily probe of the drug, food and device recall feeds; a fresh cited report the moment a new recall number appears |
| Insider flow watch (`insider-monitor`) | a US ticker | Daily probe for new Form 4 filings; a fresh insider-flow report on each new accession |
| SEC filing watch (`filing-monitor`) | a US ticker or CIK | Daily probe of the company's EDGAR submissions; a fresh filing report the moment a new filing lands |
| Solana token facts watch (`token-monitor`) | a Solana mint | Daily free probe of the on-chain facts; a fresh brief only when they change. Sold while its data source answers |
| Research question watch (`research-monitor`) | a research question | A fresh research report every 7 days, inside the per-subscription paid-run cap |
| IPO pipeline watch (`ipo-monitor`) | a keyword, or `all` | A weekly email of 424B4 pricings and new S-1 / F-1 registrations; no email on an empty week |

Operational bounds: a target is validated at checkout (the domain must parse, the manager must resolve on EDGAR); paid re-runs are capped per subscription per 30 days (alerts keep coming); a failing run backs off (1h doubling to 24h) and never sends an email, and a target that keeps failing tells the subscriber once. Billing is Stripe's recurring invoice and the Customer Portal (the manage link in every monitor email) cancels or updates it. A manage link works for 30 days from the email it came in; an expired one opens a page that emails a fresh link to the address on file for the subscription; subscription status is re-read from Stripe before every paid run, so a canceled monitor stops being fulfilled.

## Credits keys

Prepaid credits are a prepayment for Agent402's own services, for business and builder use (and, where /credits offers it, personal use in the US); they are not transferable or redeemable for cash, never expire and carry no fees. A balance with no activity for several years may have to be paid to a state's unclaimed property program, where the owner can claim it. [`/credits`](https://agent402.tools/credits) says whether packs are on sale (on a self-hosted instance, sales are switched on with `CREDITS_SALES=on`). A key (`a402_…`) pays per call:

```bash
curl -H 'Authorization: Bearer a402_…' 'https://agent402.tools/api/whois?domain=example.com'
# 200 … X-Credits-Balance: <what is left>   (list price held before the call, debited only on a final 200)
```

- **Debited only on success.** The gate holds the list price before the handler runs and converts the hold to a debit only when the final response is `200`; any error or settlement failure releases it, and so does a client abort while the call holds a hang-up forgiveness ticket. Amounts are exact to the micro-dollar.
- **Balance:** `GET /api/credits/balance` (same header) returns what is left. An insufficient or unknown key answers `402` with `{ reason, balanceUsd }`.
- **Identity-bound tools refuse credits.** The memory tools, `my-usage`, `receipts`, `attest` and `feedback` use the payer's signed wallet as identity; a credits key carries no verified wallet, so those routes answer `402` with `reason: "identity-bound"` and must be paid over an x402 rail.
- **Outside-seller routes refuse credits.** The route-execute tiers, `seller-payability`, `/api/decide/execute` and the flight routes buy from an outside seller with our wallet, so they answer `402` with `reason: "third-party-purchase"` and take a wallet payment only (x402, or MPP on a chain).
- **In the SDKs:** `agent402-mcp` (0.13.0+) reads `AGENT402_CREDITS_KEY`; `agent402-client` (0.7.0+) accepts `{ creditsKey }`. Both keep their per-call and budget caps in front of the key.

## How this fits the rest

| | Per-call tools | Report products | Monitors |
|---|---|---|---|
| Price | $0.001 and up per call | $0.60 to $2.00 per report over x402 / MPP ($0.05 for the IPO digest), or $2 to $5 by card | $5 per month per target |
| Pay with | x402, MPP, proof-of-work (pure-CPU), a credits key | x402, MPP, a credits key, or card at `/reports` | card subscription at `/monitors` |
| Who | agents | agents and people | people (agents call the underlying report directly) |
| Serving path | mostly deterministic code; the model-backed ones (LLM tiers, media, embeddings, `answer`) carry `modelBacked: true` in the `/api/pricing` listing | deterministic evidence + grounded synthesis (IPO digest: deterministic only) | the same report kits on a schedule |

Related: [[Tool Catalog]] · [[Paying with x402]] · [[Paying with MPP]] · [[MCP Connector]] · [[Self-Hosting]] (the env that enables the card paths).

## For humans: reports and monitors

The same catalog has a card-paying front door (Stripe Checkout; the operator
enables it with `STRIPE_SECRET_KEY`, otherwise these pages simply do not mount):

| Page | What you get |
|---|---|
| [agent402.tools/reports](https://agent402.tools/reports) | Buy any finished report from the table above by card (`POST /api/buy`) for $2 to $5 (the deepest tiers and the ticker pack sit at the top of that range; current prices on the page), delivered at `/r/<session>`, no wallet, no account. The card price includes payment processing; an agent paying per call pays the lower tool price for the same report. A report is generated only against a Stripe-verified paid session, once; a failed generation is refunded automatically. |
| [agent402.tools/monitors](https://agent402.tools/monitors) | $5/month subscriptions that re-run a report when something changes and email you (up to 4 full reports in any 30 days; a change past that arrives as an alert email): **domain security monitor** (free daily re-probe, full paid re-run on a security change, a certificate inside 14 days of expiry, or every 30 days), **SEC filing watch** (new filing), **Solana token facts watch** (changed on-chain facts, available while its data source answers), **fund 13F watch** (new filing), **FDA recall watch** (new recall number), **insider flow watch** (new Form 4), **research question watch** (your question researched again about once a week), **IPO pipeline watch** (a weekly email). Reports land at `/m/<id>`; manage or cancel through the Stripe Customer Portal at `/monitors/manage`. |
| [agent402.tools/credits](https://agent402.tools/credits) | Prepaid credits: a prepayment for Agent402's own services, for business and builder use (the page says whether packs are on sale and whether buyers in the US can also buy for personal use). A key (`a402_…`) sent as `Authorization: Bearer a402_…` pays a priced route; how it is debited, its balance and the routes it does not pay are under [Credits keys](#credits-keys). |

A credits key is understood by the SDKs: `agent402-mcp` reads
`AGENT402_CREDITS_KEY` and `agent402-client` takes `{ creditsKey }`.
