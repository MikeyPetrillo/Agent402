# API Reference

> **Payment wires:** every paid endpoint accepts **x402** and **MPP** (Machine Payments Protocol) on the same 402 - see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

All endpoints live at `https://agent402.tools` (hosted instance) or your self-hosted root. Discovery endpoints are free and unpaywalled. Tool endpoints require payment (x402, MPP, a prepaid credits key, or proof-of-work on the pure-CPU tools) unless `FREE_MODE=true`.

## Discovery endpoints

These are always free. No wallet, no PoW, no auth.

### `GET /api/find?q={task}&k={limit}`

Resolve a natural-language task description to the best matching tool(s). Lexical ranking against the full catalog.

```bash
curl 'https://agent402.tools/api/find?q=convert%20pdf%20to%20text&k=3'
```

Returns an **object**, not a bare array:

```json
{
  "query": "convert pdf to text",
  "count": 3,
  "topMax": 25, "returned": 3, "matched": 144, "complete": false, "truncated": true,
  "results": [
    { "slug": "pdf", "name": "PDF to text", "route": "POST /api/pdf", "price": "$0.001", "priceUsd": 0.001,
      "callExample": { "method": "POST", "path": "/api/pdf", "body": { "url": "…" } },
      "example": { "url": "…" }, "required": ["url"], "inputSchema": { },
      "category": "web", "description": "…", "score": 64.9,
      "computePayable": false, "docs": "https://agent402.tools/tools/pdf" }
  ],
  "packs": [ { "slug": "pdf-pipeline", "title": "PDF processing pipeline", "route": "/api/skill/pdf-pipeline", "price": "…" } ],
  "rarestTerm": "…", "rarestTermCovered": true
}
```

`results` holds the ranked tools; `count` and `returned` are how many came back,
`matched` how many tools scored at all, and `complete` / `truncated` say whether
this page is the whole answer (it is a capped page when `truncated` is true; raise
`k` up to `topMax` for more). `packs` holds any
matching [[Skill Pack|Skill-Packs]] for the same query, so a task-shaped question
can point at a whole workflow instead of one tool.

When no tool does the task, the rows that still come back are its nearest
word matches, not answers: the response carries `weakMatches: true`, each row
`weak: true`, and a `hint` (with `routeAcross`, a router link, when an indexed
outside seller does the task). A one-letter slip in a word of six or more
letters that no tool mentions is corrected before ranking, and the response
says what it changed in `corrected` (for example `{ "danctions": "sanctions" }`).
A task that names a conversion direction ("convert X to Y", "X into Y", "Y from
X") ranks a tool whose own name states the opposite direction below every other
match and marks that row `reversed: true`. The response then carries
`direction` (`from`, `to`, `served`, and the `reversed` slugs); when `served` is
`false` no tool here converts that way, and the answer is marked as above.
Under heavy load an uncached search may answer `503` with `Retry-After`.

### `POST /api/route`

Cross-seller Smart Order Router. Ranks the tools that match a task across Agent402 and the x402 sellers it has indexed: candidates are shortlisted by how well they match the task, then ordered by crawl health, by distinct payers over the last 30 days, by price, by a discovery listing's curated flag and by slug length, shorter first; a judgment model can then pick one from that shortlist or decline them all. Each row's `why.tiebreaks` names the order applied. The response returns the top N and carries `matched` for how many scored.

```bash
curl -X POST https://agent402.tools/api/route \
  -H 'Content-Type: application/json' \
  -d '{"query":"screenshot webpage","top":3,"include":"external"}'
```

### `GET /api/pricing`

Full catalog: every tool with its price, category, input schema, and example input.

```bash
curl https://agent402.tools/api/pricing
```

### Other discovery surfaces

| Endpoint | Returns |
|---|---|
| `GET /openapi.json` | OpenAPI **3.1.0** spec for all tool endpoints |
| `GET /llms.txt` | Agent-oriented plain-text catalog description |
| `GET /.well-known/x402` | x402 service manifest (payment capabilities, networks, wallet) |
| `GET /.well-known/agent-card.json` | Our A2A AgentCard (also served at `/.well-known/agent.json`). Declares `HTTP+JSON`, not the spec's default `JSONRPC`, because that default implies a JSON-RPC endpoint we do not run |
| `GET /.well-known/agent-registration.json` | Our ERC-8004 registration file: agent **94639** in the identity registry at `eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, owned by the wallet our 402s name as payTo. Lists every way to reach us and declares `x402Support` |
| `GET /api/reliability` | Uptime and health report |
| `GET /api/stats` | Aggregate call counts, revenue, cache statistics |
| `GET /api/leaderboard?top={n}&include={all\|external}&sort={usd\|calls}` | On-chain ranking of x402 sellers by Base USDC volume (`limit` is an alias of `top`) |
| `GET /health` | Liveness probe. The **public** body is only `{ "ok": true, "meta": { "toolCount": <n>, "build": "<short sha>" } }`. Process uptime and the operating-mode flags are **operator-only** and appear on the authenticated response, not here |

## Tool invocation

Tools accept `GET` (query params) or `POST` (JSON body), depending on the tool. The catalog (`/api/pricing`, `/openapi.json`) specifies the method and schema for each.

### `GET /api/x402/seller-trust?origin={url}` ($0.005, paid)

Trust evidence for one x402 seller origin, so a buyer can vet a seller before
routing money to it. Returns whether the origin is indexed, whether its manifest
parses, how many tools it publishes, which chains it actually advertises, how
many settled calls it has been observed receiving on-chain, and whether the
Smart Order Router would spend buyer money there. The router's gate comes back
**field by field**, so a refusal is explainable.

It never fetches the seller at call time: this is accumulated crawl and
settlement evidence, not a liveness probe.

### `POST /api/seller-dossier` ($0.05, paid)

The same question, answered from everything we hold rather than the gate alone.
One origin in, and back comes identity and crawl history; the catalog with the
**provenance of every price** (read from a live 402 or from the manifest, when
it was read, whether it is stale, whether it disagrees with the seller's own
declaration); the wallets the origin advertises set against the wallets that
were actually paid, including evidence it inherits from a shared payTo and who
else claims that wallet; settlement evidence kept **per source** rather than
summed (our own Base leaderboard, the Bazaar's measurement labeled as theirs,
Solana SPL credits, MPP transfers); the router's dispatch verdict per chain with
its reason and any recent refusal; and what each route delivered when our
router called it, paid calls and the unpaid non-answers it refused to resell
alike.

Each catalog row carries that delivery record as `responseDelivery`, the name
the index's rows use. `ourPaidCalls` is deprecated: it carries the same value
and stays in the answer for readers of the earlier name.

It ends in written flags and deliberately carries **no score** - a number
reads as a verdict we did not measure. Like `seller-trust` it never fetches the
seller: it is the assembled record, which is why it is priced above the list
endpoints.

### `POST /api/seller-payability` ($0.10, paid)

The live counterpart to the two reads above: this one **spends real USDC from
our wallet** to find out whether a seller can actually be paid right now. It
reports the unpaid call's status, the 402 decoded (accepts, chains, payTo,
asset, price), whether the accept's EIP-712 domain name matches the token it
names (the defect that silently makes a whole catalog unpayable to every stock
client), whether a stock client's signed payment was accepted, the settlement
receipt and transaction, a slice of the response body, and how long each leg
took. Up to $0.02 of the seller's price per check. Point it at your own endpoint
before you launch. Sellers of the jobs route-and-execute never buys (messages,
calls and mail to people, data whose source bars resale, personal data) are not
covered: the check answers 409, pays nobody and charges nothing.

### Signed SQL check results

`POST /api/sql-guard` ($0.004) reviews one SQL statement an agent is about to run
and returns a verdict (`pass` / `warn` / `block`) with the risks named; on `pass`
it also returns an Ed25519-signed check result (the `certificate` field) binding
that verdict to the SHA-256 of the exact statement. `POST /api/sql-cert-verify` ($0.001) is the gate your database
layer calls before it obeys the agent, checking the signature, the version, the
expiry, and that the statement hash matches. See [[Tool Catalog]] for the full
behavior and the honest scope of the check.

### Report products (`/v1`)

Outcome-priced reports on the same 402: `POST /v1/research` ($0.60; `/pro` $0.85, `/max` $1.10, `/market-brief` $0.85), `POST /v1/dossier` ($0.85; `/max` $1.10), `POST /v1/ticker-pack` ($2.00), `POST /v1/fund` ($0.60; `/max` $0.85), `POST /v1/filing-report` ($0.85), `POST /v1/domain-audit` ($0.60; `/pro` $0.85), `POST /v1/recall-report` ($0.60), `POST /v1/insider-report` ($0.60), `POST /v1/token-brief` ($0.60, on a server that sets `RUGCHECK_TOOLS=on`), `POST /v1/token-risk` ($0.60; `/pro` $0.85), `POST /v1/linkedin-article` ($1.10), `POST /v1/ipo-report` ($0.05, deterministic). JSON bodies and inputs are on [[Reports and Monitors|Reports-and-Monitors]]; all are wallet-only (x402 / MPP / prepaid credits), never proof-of-work, never cached.

### Card front door and credits

`/reports`, `/monitors` and `/credits` are HTML pages backed by Stripe Checkout (`POST /api/buy`, `POST /api/subscribe`, and for credits `POST /credits/account/buy`, made signed in to the balance page with the email the credits go to: a six-digit code emailed to that address and typed on the same page, after which a pack chosen on `/credits` opens its checkout, and the thanks page shows the new key once to the browser that paid; each answers `503` when the instance has no Stripe key, and the credits routes answer only while `CREDITS_SALES` is on, off by default; existing keys keep working either way. `POST /api/credits/checkout` answers `401` with the sign-in pointer while sales are on). Each report's card price is listed on `/reports` and each monitor's monthly price on `/monitors`: the card price includes payment processing, and an agent paying per call pays the lower tool price for the same report. A paid report renders at `/r/<session>`, a monitor report at `/m/<id>`. A prepaid credits key pays any priced catalog route with `Authorization: Bearer a402_…` (the response carries `X-Credits-Balance`; insufficient or unknown keys get `402` with `{ reason, balanceUsd, topup }`; identity-bound routes answer `402` `reason: "identity-bound"`, and the routes that buy from an outside seller with our wallet (the route-execute tiers, `seller-payability`, `/api/decide/execute` and the flight routes) answer `402` `reason: "third-party-purchase"` because credits pay Agent402's own services only), and `GET /api/credits/balance` with the same header returns the balance. A key is sent only in the Authorization header: a URL that carries one answers `400` `reason: "key_in_url"`. `POST /api/credits/revoke` with a key disables it without spending it and answers the same for every key; new keys start `a402_ck_`, and every key matches `a402_[A-Za-z0-9_-]{32,64}`.

### OpenAI wire paths

Chat, embeddings, rerank, image and video generation, and text-to-speech are also served OpenAI-compatibly under `/v1` - `POST /v1/{nano,auto,pro,premium}/chat/completions`, `POST /v1/chat/completions`, `POST /v1/grounded/chat/completions`, `POST /v1/metered/chat/completions` (the 402 quotes each request from its body), the Anthropic Messages wire at `POST /v1/{nano,auto,pro,premium}/messages` and `POST /v1/messages`, the OpenAI Responses wire at `POST /v1/{nano,auto,pro,premium}/responses` and `POST /v1/responses`, `POST /v1/embeddings`, `POST /v1/rerank`, `POST /v1/images/generations`, `POST /v1/images/fast`, `POST /v1/images/pro`, `POST /v1/videos/generations`, `POST /v1/audio/speech`, with `GET /v1/models` free. See [[LLM Gateway (OpenAI /v1)|LLM-Gateway]] for tiers, the metered tier, the model-optional auto router, streaming, and caching. `POST /api/route/execute` (and its `execute-plus`, `execute-mid`, `execute-max`, `execute-pro` rungs) runs the resolver's top pick in one paid call, and `POST /api/my-usage` returns the paying wallet's own purchase history.

### GET example

```bash
curl 'https://agent402.tools/api/dns?name=example.com&type=A'
```

### POST example

```bash
curl -X POST https://agent402.tools/api/hash \
  -H 'Content-Type: application/json' \
  -d '{"text":"hello world"}'
```

### Response shape

Successful responses return `200` with a JSON body. The shape varies by tool but is documented in each tool's `inputSchema` / example in the catalog.

## Payment headers

### x402 flow (USDC)

1. Call a paid tool without payment.
2. Server responds `402` with a JSON body containing `x402Version`, `accepts` (array of payment options: price, network, asset, pay-to address).
3. Sign a USDC `transferWithAuthorization` from your wallet.
4. Retry the same request with the payment header (as specified by the x402 protocol).
5. The facilitator verifies and settles on-chain; the server returns the tool result.

```bash
# Step 1: see the quote
curl -i -X POST https://agent402.tools/api/hash \
  -H 'Content-Type: application/json' \
  -d '{"text":"hello"}'
# HTTP/2 402
# payment-required: eyJ4NDAyVmVyc2lvbiI6Mi... (base64 JSON, authoritative)
# {"altPayment":{...},"x402Version":2,"error":"Payment required","resource":{...},"accepts":[{"scheme":"exact","network":"eip155:8453","amount":"1000",...}],"extensions":{...}}
```

See [[Paying with x402]] for full code examples in JavaScript and with Stripe's `purl`.

### Proof-of-work flow (free tier)

1. `GET /api/pow/challenge?slug={tool}`: receive `{ challenge, difficulty, token, expiresAt }`.
2. Find a `nonce` such that `sha256(challenge + ":" + nonce)` has at least `difficulty` leading zero bits.
3. Retry the tool request with header `X-Pow-Solution: {token}:{nonce}`.

```bash
# Get challenge
curl 'https://agent402.tools/api/pow/challenge?slug=hash'

# After solving, call the tool
curl -X POST https://agent402.tools/api/hash \
  -H 'Content-Type: application/json' \
  -H 'X-Pow-Solution: TOKEN:NONCE' \
  -d '{"text":"hello"}'
```

Challenges are single-use, short-lived, and scoped to exactly one slug. See [[Paying with Compute]] for a reference solver.

## Idempotency

Send an `Idempotency-Key` header to enable idempotent requests. If the same key is seen again for the same method, path, payment credential and request body, the server replays the cached result without re-charging.

```bash
curl -X POST https://agent402.tools/api/hash \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: my-unique-key-123' \
  -H 'X-Pow-Solution: TOKEN:NONCE' \
  -d '{"text":"hello"}'
```

Cache key formula: `sha256(METHOD + path + Idempotency-Key + gate-credential + sha256(body))`. Replays carry `X-Idempotent-Replay: true`.

**A re-sent EVM payment is replayed without a key.** An x402 EVM authorization is single-use (one nonce), so it names exactly one call: a request re-sent with the same signed payment, to the same route with the same body, inside the replay window, is answered from its first answer with no handler run and no second settlement, and carries `X-Replayed-Answer: 1` beside `X-Idempotent-Replay: true`. A copy sent while the first is still running gets `409` with `Retry-After` and is not charged. Identity-bound routes (memory, attest, feedback, my-usage), routes with a lasting effect (such as the route-execute tiers) and streamed calls keep the explicit-key behavior only. A proof-of-work token and a credits key never derive a key this way: without an `Idempotency-Key`, a repeat on those is a new call.

The cache is **settlement-aware**: a response body is captured when the handler produces it but is only committed to the cache once the *final* status is `200`, i.e. after settlement succeeded. A `200` whose settlement then failed (and therefore became a `402`) is never cached and never replayed. Streamed responses are never replayable.

A copy of a keyed call sent while the first is still running (a client that timed out and retried early) gets `409` with `Retry-After` and does not run; retry after that and you get the first call's answer.

## Async jobs (slow routes)

Reports, video, the premium image and `/api/decide/execute` can take one to four minutes. Each slow route says so in machine-readable form: an `async` block on its `/api/pricing` row and its `/openapi.json` operation (`x-agent402-async`) with `expectedSeconds` (the typical measured run) and `maxSeconds` (the run budget), a "slow" marker on its `/llms.txt` line, and on its `402` an `X-Async-Recommended: respond-async; expected-seconds=…; max-seconds=…` header plus the same `async` block in the JSON body (the `PAYMENT-REQUIRED` header is unchanged). Send the **paid** call with `Prefer: respond-async` and it answers `202` at once with a job link instead of holding the connection. The route-execute tiers, `seller-payability` and the fast and pro image tiers accept the header too, without being advertised as slow:

```bash
curl -X POST https://agent402.tools/v1/research \
  -H 'Content-Type: application/json' \
  -H 'Prefer: respond-async' \
  -H 'PAYMENT-SIGNATURE: <your payment>' \
  -d '{"query":"x402 adoption"}'
# 202 {"jobId":"…","status":"working","state":"queued","stage":"queued","statusUrl":"/api/jobs/…","pollIntervalSeconds":5}

curl https://agent402.tools/api/jobs/<jobId>   # free; poll until status is completed or failed, waiting Retry-After seconds
# {"status":"working","state":"running","stage":"searching","steps":{"done":1,"total":5},"progress":0.2,"progressEstimated":false,"etaSeconds":64,…}
```

`status` keeps its original values (`working`, then `completed` or `failed`), so an existing poller is unchanged. The lifecycle is in `state`: `queued` until the paid handler starts (the payment has been verified), `running` while it works, then `succeeded` or `failed`. While it runs it reports a `stage` (video: `submitted`, `generating`, `downloading`, `encoding`; reports: their named steps with `steps.done` of `steps.total`), a `progress` from 0 to 1 and an `etaSeconds`. A route that does not report its own steps shows elapsed time against its typical run, marked `progressEstimated: true`. Every state that is not final sets `Retry-After`; wait that long between polls. agent402-client and agent402-mcp do all of this on their own for the slow routes.

The call runs on the server with your payment and **settles only when the answer is ready**, except a Tempo transfer sent before the call, which is repaid after on-chain proof if the run fails: a failed run is not charged on x402, and a refused payment ends the job with its `402`. A completed job carries the route's answer in `result.body` and its payment receipt in `result.headers`. The link is the job's only key and expires after one hour; a client may run four jobs at once. A call without a payment gets the ordinary `402`. A **paid** call to a slow route whose `maxSeconds` is past the sync window (20 s) needs one of two headers: `Prefer: respond-async` (a job, as above) or `Prefer: wait=<maxSeconds>` (the answer on this connection; the `async` block names it as `preferWait`). A paid call with neither is answered `400` with `error: "respond_async_required"` before any payment is verified, so nothing is charged; agent402-client 0.8.16 and later is run as a job on its own. The routes that accept the header without being advertised as slow behave as before. Some calls are paid before they run; a failed one can be retried free with the same payment, or is refunded.

### Job-done notices

On a server that sets `JOB_NOTIFY=on` (off by default), a job can tell you when it ends, so you do not have to poll. Both options are optional and can be used together. Either notice is sent only for a run whose payment or proof of work the gate accepted: a job whose payment is refused ends with its `402` and no notice.

- **Webhook:** send `X-Agent402-Notify-Url: https://…` beside `Prefer: respond-async`. The URL must be https, carry no credentials and name a host that resolves to public addresses only; anything else is refused with `400` before the job is made, so nothing runs or is charged. The `202` carries `notify.secret`. When the job reaches a final state, the server sends one `POST` with `{"event":"job.finished","kind":"job","id":"…","status":"completed","statusUrl":"/api/jobs/…","finishedAt":"…"}` and an `X-Agent402-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the secret>` header (the same scheme as price webhooks). The result itself is never sent; fetch it from `statusUrl`. A redirect is not followed. An answer other than `2xx` or `410` is retried a few times, then dropped.
- **Email:** on a job paid with a prepaid credits key (`Authorization: Bearer a402_…`), send `"notifyEmail": true` in the JSON body (or `X-Agent402-Notify-Email: account`). The one message goes to the email on that credits balance, the address its card purchase gave, where its receipts already go. Naming that same address also works; any other address, or an email asked for on a call paid any other way, is refused with `400` before the job is made, so nothing runs or is charged, and the refusal names no address. The field is taken out before the tool reads its input, and the address is never shown in an answer, a log or the job link. When the job ends, one plain message names the job, its final status and, when it completed, the link to its result. The message says why it was sent, is the only one sent for that job, and carries a link to a page whose button stops all job-done email to that address (opening the link alone changes nothing; the stop also rides as a one-click `List-Unsubscribe` header); the stop list holds a keyed hash of the address, never the address. Sends are limited per address and per client address (an IPv6 client by its /64). Past a limit the call still runs as usual and the `202` says `notify.email: "not-sent"`. Whatever is chosen, the `202`'s job link (`GET /api/jobs/<id>`) is the status page an app can poll.

The URL and the address are kept in the server's memory only, never in the job record, and are deleted once the notice is sent or given up, when the job is canceled, or when the job link expires, whichever comes first. A notice that cannot be delivered leaves the job's result and its charge as they were. On the MCP connector a call that runs as a task takes the webhook in `_meta["org.agent402/notify-url"]`; a task is paid from a wallet, so an email (`notifyEmail` or `_meta["org.agent402/notify-email"]`) is refused there before the run (see [[MCP Connector|MCP-Connector]]).

## Inline images

The image tools take an image inline as well as by URL: a `data:` URL (`data:image/jpeg;base64,…`) or bare base64 in the `image` field. A `data:` URL in a `url` field is also read inline, and `images-to-pdf` takes an `images` list. This lets an agent pass a photo it already holds without hosting it first. Nothing is fetched for an inline image. It is checked in this order before any decoder sees it:

1. the decoded size, computed from the base64 length before anything is decoded (`413` past the tool's cap);
2. the format, read from the image's own first bytes; a `data:` type that names a different format, or bytes that are not an image the tool reads, answer `415`;
3. the width and height in the file's header, held to the tool's pixel limits before the image is decoded.

PNG and JPEG are read everywhere; some tools also read GIF, BMP, TIFF, WebP or PNM, as each tool's input schema says. On a server that sets `HEIC_DECODE=on` (off by default), HEIC photos (HEVC-coded, the format phone cameras write by default) are read by the image tools, `image-ocr`, `barcode-decode` and `images-to-pdf`; with it off, a HEIC photo sent to one of them answers `415`, asking for the photo as JPEG or PNG, converted on the caller's own device. On a server that takes payment, the proof-of-work tools among them (`image-resize`, `image-convert`, `image-thumbnail` and `barcode-decode`) decode a HEIC photo on a paid call; a free or proof-of-work call with one answers `415`. With the switch on, the file's HEIF boxes are read first, and a declared size past the tool's pixel limits answers `413` and a coding other than HEVC (an AV1-coded HEIF or AVIF file, for one) answers `415`, both before anything is decoded. The photo is then decoded in a thread of its own, under a memory ceiling and a deadline (`422` past either), into PNG (JPEG for `images-to-pdf`) for the tool. `image-exif` reads a HEIC photo's EXIF from the file without decoding it. The wallet-only image tools take a request body of up to 13 MB. The proof-of-work image tools keep the 100 KB request body on their HTTP routes. On the hosted MCP connector, a tool call can carry an inline image of the tool's full size (a message up to 13 MB, made of one long value rather than many small ones). The image is used to answer the call and is not stored.

## Rate limits

| Surface | Limit | Notes |
|---|---|---|
| PoW tier | Natural (CPU cost per challenge) | 150+ pure-CPU tools only; difficulty 16 = ~65k hashes |
| MCP connector (`/mcp`) | 20/min, 120/hr per IP | Free pure-CPU set via `catalog.call`; override with `AGENT402_MCP_MAX_PER_MIN/HOUR`. Wallet-only tools are payable in the call over x402 or MPP, and a call that carries a payment is not held to this free limit |
| Card endpoints: `/api/buy`, `/api/subscribe`, `/api/credits/checkout`, `/credits/account/buy` and session reads | per-IP | Each makes an outbound Stripe call, so they are capped and unknown session ids are negatively cached |

## Error format

All errors return a JSON body with an `error` string field.

```json
{ "error": "description of what went wrong" }
```

### Status codes

| Code | Meaning |
|---|---|
| `400` | Bad request: missing or invalid input parameters |
| `402` | Payment required: x402 quote in the `payment-required` header, mirrored as the same object in the JSON body (MPP challenges in `WWW-Authenticate: Payment`); for a prepaid credits key, a JSON body with `reason` (`insufficient`, `unknown`, `disabled`, `identity-bound`, `third-party-purchase`) and `topup` |
| `404` | Tool not found |
| `409` | Conflict: the request cannot be served as asked, and the body says how to fix it. Three cases: a keyed call whose first copy is still running (retry after `Retry-After`), an execution tier too small for the resolved tool (retry on the rung named in the error, or call the tool directly), and external routing on a chain with no spending wallet (the error names the chains that are supported) |
| `413` | Payload too large: for the memory tools, the namespace quota is full: either the per-namespace key count (`MEMORY_MAX_NS_KEYS`, default 10,000) or the total-value byte budget (`MEMORY_MAX_NS_BYTES`, default 32 MB). Delete keys or shrink values |
| `422` | Unprocessable: the payment itself is structurally unusable. On Algorand, a signed transaction whose validity window cannot outlive the tool is rejected *before* the handler runs, so a dead transaction is never started. Re-sign with a longer validity window |
| `429` | Refused before the tool runs: one of the documented limits, such as a rate limit or a wallet whose balance does not cover its paid calls in flight (the body carries `attribution: "ours"`, a `hint` and `reason` naming the class, such as `cover-short` and `cover_short`, and a `fix`). Not charged on x402; a Tempo transfer sent before the call is recorded as owed and repaid after on-chain proof. Retry after `Retry-After` when present |
| `500` | Internal server error |
| `502` | Bad gateway: upstream dependency failed. On the chat wires, a model provider that refuses the request itself (for example a model with no endpoint for the request's tools) answers `400` with the reason instead, once failover has tried the next model |
| `503` | Service unavailable: an upstream did not answer within the tool's deadline or could not be reached (the body names the upstream and the step and carries `attribution: "ours"` with `hint: "our-deadline"` when our own time limit passed, or `attribution: "unknown"` with `hint: "connect-failed"` when the connection failed before any answer; nothing was charged, except a Tempo transfer sent before the call, which is recorded as owed and repaid after on-chain proof), an upstream rate limit or failure (`attribution: "upstream"`), this server's own key, allowance or pacing with a source (`attribution: "ours"`, `hint: "our-key"`, `"our-allowance"` or `"our-pacing"`), or an optional integration that is unconfigured on this instance |
| `504` | Gateway timeout: the work did not finish in time. The buyer's own payment window ran out before the work could finish and still settle (route-execute, seller-payability, flights), a model or media generation ran past its limit, or a URL the request named did not respond; nothing was charged, except a Tempo transfer sent before the call, which is recorded as owed and repaid after on-chain proof. A data upstream behind a tool that is slow answers `503` |

Handlers throw errors with `.statusCode` set; the server maps these to the appropriate HTTP response.

**On x402, every code in the `4xx`/`5xx` rows above cancels settlement**, so none of them charge you. Only a `200` that then settles successfully is billed. The exceptions: a Tempo push transfer over MPP is final when sent, so a call that then fails is recorded as owed and repaid on-chain through the refund ledger; and a few tools charge a `200` that carries a partial result by design and say so in their description. See [[Architecture]] for the ordering. Some calls are paid before they run; a failed one can be retried free with the same payment, or is refunded.

A paid call sent with `Prefer: respond-async` to a slow route answers `202 Accepted` with a job link instead of the result; nothing is charged on x402 until the answer is ready (see Async jobs).

## See also

- [[Tool Catalog]]: what the 500+ tools are and how agents discover them
- [[Paying with x402]]: USDC payment flow with code examples
- [[Paying with Compute]]: proof-of-work protocol and reference solver
- [[MCP Connector]]: hosted connector and the `agent402-mcp` npm server
- [[Self-Hosting]]: deploying on your own infrastructure
