# Paying with x402 (USDC)

[x402](https://x402.org) is an open HTTP payment standard (the `402 Payment Required` status, finally used). Settlement runs through x402 facilitators that verify and settle each payment on its chain, and stock client tooling pays it (`purl`, below, is one). x402 is one of the two wires underneath [[Agentic Finance]]: the other is [[MPP|Paying-with-MPP]], answered on the same 402.

## The flow

1. Client calls a paid endpoint.
2. Server replies `402` with a machine-readable quote: price, asset (USDC), network (`eip155:8453` = Base mainnet), and the pay-to address.
3. Client signs a USDC `transferWithAuthorization` from its own wallet (no gas needed: the facilitator sponsors it) and retries with the payment header.
4. Facilitator verifies + settles on-chain; the server serves the result. End-to-end this is seconds.

The payer needs **only USDC on Base, Solana, Polygon, Arbitrum One, Monad, Celo, Arc, Ink, Stellar, or Algorand**, no account, no API key. Agent402 also accepts **USDG on Robinhood Chain** (see [[Robinhood Chain (USDG)|Robinhood-Chain]]) and **USD1 on BNB Chain**.

On Base, an x402 exact payment is a signature (EIP-3009): the facilitator submits it and pays the gas, so the paying wallet needs only USDC, no ETH.

## What the 402 carries

The payment requirements ride in the `PAYMENT-REQUIRED` response header (base64 JSON), which is
where the x402 v2 spec puts them and where clients should keep reading them: the header is
authoritative. The JSON body carries the same PaymentRequired object (`x402Version`, `error`,
`resource`, `accepts`, `extensions`) beside our own fields (`altPayment` on tools that take
proof-of-work, and `reason`, `hint` and `retry` when a payment was refused), so a reader of
either finds the offer and the two never disagree.

While prepaid credits are on sale, a route a credits key pays also carries `cardCredits`: the
URL of the page that sells them, by card or another payment method Stripe offers at checkout.

A first-contact body also carries `payment`: this request's `price` in dollars on the `network`
it names (each `accepts` entry keeps its own network's amount), one sentence on paying,
`noWallet` on a tool that takes proof-of-work, `quote` on a route priced from its body (the
model, request size and output cap you sent), and links to `/llms.txt`, the pay section of
`/agents.md` and the MCP connector.

A refused payment's body leaves out the header's one-line `error`: its `hint` (or, for an MPP
credential, the problem's `detail`) says what went wrong, and a client that reads `error` first
reads that instead. `retry` says what kind of change helps:

- `same-payment` means send the same payment again after `Retry-After`, with no new signature.
- `watch-transaction` (the body lists `transactions`) and `check-wallet` (it lists none) mean
  the settlement is not confirmed (`reason: "settlement-unconfirmed"`) and the transfer may
  still land, so do not sign a new authorization for that call before the expiry the body
  names (`authorizationValidBefore`, `lastValidRound` or `expirationLedger`), or, when it names
  none, before the paying wallet shows whether the transfer landed, and read `refundStatusUrl`
  (a free refund lookup) when it is there. The same payment sent again, in any encoding, gets
  the same answer without the call running.
- `fresh-authorization` means sign a new payment. With `reason: "settled-refund-owed"` the
  earlier transfer of that payment landed and is booked as owed to the paying wallet, repaid
  after on-chain proof (`transactions` names it, `refundStatusUrl` shows where the repayment
  stands), so that call was charged and not served.
- `fund-wallet` means the paying wallet holds too little of the asset (`reason:
  "insufficient-funds"`) or has no account for it yet (`reason: "no-token-account"`: no USDC
  token account on Solana, no trustline on Stellar, not opted in on Algorand), so a new
  signature alone is refused the same way: fund the wallet or pay on another listed network,
  and wait the `Retry-After` before trying the same wallet again. That body also carries
  `needs`: the `network`, `asset` and `amount` (base units, with `usd`) the refused call asked
  for.

A Solana refusal body with `requote: true` means the facilitator that quote named refused the
x402 payment before broadcasting it: nothing was charged, so request the route again without
a payment header and sign against that fresh 402, which names another facilitator's fee payer
when one is available.

A Solana refusal with `reason: "blockhash-expired"` means the x402 payment's transaction names
a recent blockhash that was no longer valid when it was checked or settled (a Solana
transaction lands for 150 blocks after its blockhash, about 30 seconds at the current block time):
nothing was charged on x402, so ask for a fresh 402 and build the transaction on a fresh
blockhash.

Every route's challenge is valid under `@x402/core`'s own schemas (CI runs all 500+ routes
through the official parser), and it carries a typed output schema twice: inside the `bazaar`
discovery extension (with the input schema and an example) and as `accepts[0].outputSchema` on
the first accept, so a client that reads the spec's field knows the response shape before it
pays. The schema sits on the first accept only: a buyer echoes its chosen accept back in the
payment, so one copy is what keeps the challenge under the header ceiling. The field is not
signed, so an echoed accept that carries no `outputSchema`, or one from an earlier 402, still
matches when every other term is the same: a payment signed just before a release that changed
a route's output schema is accepted.

### Naming your wallet's network

A request may name the network its wallet pays on in the `X-Agent402-Network` header: a chain
name in lowercase, such as `celo` or `solana`, or a CAIP-2 id such as `eip155:42220`. The 402 then lists that network's
accepts first, and keeps one that the 16-accept limit would leave out of the standard 402. It
is a preference only: prices, payees and every other term are the same, a payment on that
network verifies as on any other, and a header that names no network the route offers is
ignored (the 402 is the standard one). Every 402 varies on the header. `agent402-client`
(`network`, or the first network `withNetworkPreference` names) and `agent402-mcp` (the first
`AGENT402_NETWORKS` entry) send it on paid calls.

### A small header limit

A client whose parser caps one header line near 8 KB (Python aiohttp's default `max_line_size`
and `max_field_size` are 8190) reads the 402 one of two ways. Raise the limit:
`aiohttp.ClientSession(max_line_size=32768, max_field_size=32768)`. Or send
`X-Payment-Compact: 1` (a User-Agent that names aiohttp gets the same without it) for a PAYMENT-REQUIRED header
under 7,500 bytes: the resource, the Bazaar extension and the builder code unchanged, the Base exact accept first,
each other exact accept that fits, and a `compact` field whose `fullOfferIn` names the body,
which keeps every accept. A payment signed from the compact header settles the same way. The
paywall's 402 body states the header's size in `paymentRequiredHeader`. The compact header and
`paymentRequiredHeader` are served when enabled, which is the default; a self-hosted server turns
both off with `PAYMENT_REQUIRED_COMPACT=off`.

## JavaScript (x402 v2 SDKs)

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("https://agent402.tools/api/extract", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://agent402.tools/guides/x402-in-5-minutes" }),
});
console.log(await res.json());
```

## Batched option on Arc and Base (Circle Gateway)

Where an instance turns it on (`GATEWAY_NANOPAYMENTS`, see [[Self-Hosting]]), the 402 on Arc and Base carries a second `exact` accept beside the plain one, at the same price and to the same payTo, whose `extra.name` is `GatewayWalletBatched`, with an `extra.version` and an `extra.verifyingContract` beside it.

The plain accept stays first, so a client that ignores `extra.name` keeps paying it. Whether it is on right now is machine-readable: `/api/pricing` (`payment.acceptKinds`, `payment.gatewayNanopayments`), `/.well-known/x402`, `/api/rails` (`gatewayBatched`) and `/llms.txt`.

- **Before the first call:** deposit USDC into Circle Gateway (an on-chain
  transfer the buyer makes and pays gas for).
- **Each call:** sign the same EIP-3009 `TransferWithAuthorization` under the
  accept's Gateway domain (its name, version and verifyingContract, with the
  network's own chainId), for exactly the quoted amount, with the validity
  window the accept's `maxTimeoutSeconds` sets. No gas per call: Circle Gateway verifies the
  signature against the deposit and settles it off chain in batches. EOA
  signatures only on this option.
- **If Gateway has not confirmed it yet:** the answer is a `402` with
  `Retry-After` and reason `settlement_pending`. Resend the same request with
  the same payment header (never a new signature) and it is served once Gateway
  confirms it, with no second charge. A batched payment Gateway settles and that
  is never served is recorded as owed to the paying wallet and refunded under
  the [refund policy](https://agent402.tools/terms).
- **Where it is not offered:** identity-bound routes (memory, attest, feedback,
  my-usage) and routes with a lasting effect (such as the route-execute tiers,
  `/api/decide/execute` and the flight routes, which buy from outside sellers)
  carry the plain accept only.

`agent402-client` 0.8.20 and later pays the batched accept when constructed with `{ gateway: { signer } }` (an EIP-712 signer whose address holds a Gateway deposit; off by default, and a 402 with no batched accept falls back to the payment `fetch`); `agent402-mcp` and a stock x402 client pay the plain accept, the first one they can pay.

The mechanism, the SDK option and the signing helpers are on [[Circle Gateway (batched USDC)|Circle-Gateway]].

## Paying over MPP instead (dual-stack)

Every wallet-paid endpoint also speaks **MPP** (Machine Payments Protocol: the
IETF-track `Payment` HTTP auth scheme from [tempoxyz/mpp](https://github.com/tempoxyz/mpp)),
and now offers TWO MPP methods: `evm` (below, same URL, same price, same
on-chain USDC settlement as x402, just a different HTTP dialect) and `tempo`
(native settlement via [Tempo](https://tempo.com)'s own relay, TIP-1034/
TIP-20, no x402 facilitator, a genuinely different mechanism; use
`tempo.charge` from `mppx/client` the same way `evm.charge` is used below).
MPP responses add a signed `Payment-Receipt` header either way. With the
reference [`mppx`](https://www.npmjs.com/package/mppx) client:

```js
import { Fetch, evm } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const payFetch = Fetch.from({
  methods: [evm.charge({
    account: privateKeyToAccount(KEY),
    currencies: [evm.assets.base.USDC, evm.assets.celo.USDC], // the tokens the evm method may sign for
    maxAmount: "1.00",
  })],
});
const res = await payFetch("https://agent402.tools/api/uuid"); // 402 -> sign -> paid retry -> 200
console.log(res.headers.get("payment-receipt"));               // signed MPP receipt
```

The buyer's client picks the dialect: mppx prefers the native MPP challenge and
pays via `Authorization: Payment`; x402 clients keep using `PAYMENT-SIGNATURE`.
An MPP `evm`-method buyer and an x402 buyer settle the identical EIP-3009
authorization; an MPP `tempo`-method buyer settles via Tempo's own relay
instead: different mechanism, same price.

## Paying in bitcoin (`lnbtc`)

Where `X402_LNBTC=on`, a GET with no body on a route that takes bitcoin over Lightning also gets an
`exact` accept on `lnbtc:000000000019d6689c085ae165831e93`: a BOLT11 invoice bound
to that request, paid before the tool runs, with the preimage as the payment. A
run that then fails is recorded as owed and repaid in sats on your claim. The
accept, a client and the refund claim are on [[Lightning (bitcoin)|Lightning]].

## The same 402 sells report products

The outcome-priced report routes (`POST /v1/research`, `/v1/dossier`, `/v1/ticker-pack`, `/v1/fund`, `/v1/filing-report`, `/v1/domain-audit`, `/v1/recall-report`, `/v1/insider-report`, `/v1/token-brief` (on a server that sets `RUGCHECK_TOOLS=on`), `/v1/token-risk`, `/v1/linkedin-article`; $0.60 to $2.00, and $0.05 for the `/v1/ipo-report` digest) answer the same 402, so a client that pays a $0.001 tool pays a $0.85 dossier the same way. Every report route above except the `/v1/ipo-report` digest runs for minutes and settles after the report is written, so those routes offer only the EVM exact accepts. People without a wallet buy the same reports by card at [`/reports`](https://agent402.tools/reports) for $2 to $5, where the price includes payment processing. A prepaid credits key pays Agent402's own routes by sending `Authorization: Bearer a402_…` instead of a payment header; the credits gate holds the list price and debits only on a successful answer. Details on [[Reports and Monitors|Reports-and-Monitors]].

## Command line: Stripe's `purl`

Stripe's open-source [purl](https://github.com/stripe/purl) ("curl for paid endpoints") works against Agent402 out of the box: a dispatchable CI job checks that it parses our 402 and, when its test wallet holds funds, pays one:

```bash
purl wallet add --name me --type evm -k 0xYOUR_KEY -p yourpass --set-active=true
purl --dry-run "https://agent402.tools/api/dns?name=example.com&type=A"  # see the quote
purl "https://agent402.tools/api/dns?name=example.com&type=A"            # pay + get result
```

## Spend controls

Client-side caps belong on the buyer:

- **purl:** `PURL_MAX_AMOUNT` (atomic units; 1000 = $0.001 USDC).
- **agent402-mcp:** `AGENT402_MAX_PER_CALL` (refuse any single call above this USD price; on by default at 5, `0` or `off` disables it) and `AGENT402_BUDGET` (opt-in hard session cap; unset means none). Both are enforced on the payment that is signed, priced from the known decimals of its asset, so a confused model cannot drain the wallet.

## Verifying you weren't cheated

Every settled Base call on the plain accept is an on-chain USDC transfer to **`agent402.base.eth`** (a Base name resolving to the public revenue wallet, which also receives on the other EVM chains): auditable by anyone at [Basescan](https://basescan.org/address/0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0#tokentxns). The receiving address for every other rail (Solana, Stellar, Algorand, Tempo) is in [`/.well-known/x402`](https://agent402.tools/.well-known/x402), and settled transactions by rail are on [`/revenue`](https://agent402.tools/revenue). A Circle Gateway batched payment settles off chain at Gateway, not as a transfer to that wallet: its receipt names Gateway's transfer id, and `/revenue` counts those sales from the sales ledger with that label. The service also publishes served-call counters at [`/api/stats`](https://agent402.tools/api/stats); the chain, not the counter, is the source of truth.
