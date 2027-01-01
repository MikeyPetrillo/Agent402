# Credits keys

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

A credits key (`a402_...`) is a prepaid balance for an AI agent's tool calls. Its owner can set a spending limit per call and per day. Send it as `Authorization: Bearer a402_...`: it pays for this server's own services, and a call that succeeds is debited at its list price. The [`/credits`](https://agent402.tools/credits) page says whether keys are on sale; a key keeps spending its balance either way.

## How a call is paid

- The server authorizes the call against the key's balance before the handler runs and debits the list price only on a successful answer; a refused or failed call debits nothing.
- Every answer carries what is left in `X-Credits-Balance`, and `GET /api/credits/balance` with the same header reads it.
- A credits key pays for this server's own tools only: the routes that buy from an outside seller (the route-execute tiers, `seller-payability`, `decide-execute`) and the wallet-scoped routes (memory, attest, feedback, my-usage) refuse it and need a wallet.
- A credits payment is never settled first.
- A key spends only its own balance. While credits are on sale its owner can set a limit per call and per day on the balance page ([`/credits/account`](https://agent402.tools/credits/account)); a call priced above the per-call limit, or one that would pass the daily limit, is refused and debits nothing.

`agent402-client` takes the key as `creditsKey`, and `agent402-mcp` reads it from `AGENT402_CREDITS_KEY`. In `agent402-mcp` the pure-CPU tools run free through proof-of-work and use no credits, unless `AGENT402_PREFER_POW=off`. See [[agent402-client]] and [[MCP Connector]].

## In Claude and other MCP apps

Add `https://agent402.tools/mcp/credits` as the connector in place of `/mcp`. The app asks you to sign in: give the email the key was issued to, enter the code sent there, then choose the balance and a daily cap. Paid tool calls are then paid from that balance, with no key pasted into the app and no wallet. The tools that need a wallet (above) stay out of reach there. A server offers this connector while `MCP_OAUTH` is `on` and credits are on sale.

## Running it on your own server

| Setting | Effect |
|---|---|
| `STRIPE_SECRET_KEY` | Mounts `/credits` and the credits gate ([[Card Payments|Card-Payments]]) |
| `STRIPE_WEBHOOK_SECRET` | Lets the server learn that a purchase was paid. A self-hosted server sells no credits without it |
| `CREDITS_SALES` | `on` opens new credit sales, once every other setting here is in place; unset keeps them off (the checkout answers 503) and existing keys keep working either way |
| `MCP_OAUTH` | `on`, with credits on sale, mounts the signed-in connector at `/mcp/credits` |
| `CREDITS_GUARDS_FILE` or `CREDITS_GUARDS_JSON` | Your private limits table, as a file path or as the JSON itself (raw or base64). Without a complete one nothing is sold, and a self-hosted server refuses the example file while its values are unedited |
| `EMAIL_FROM` with `RESEND_API_KEY` or `ZEPTOMAIL_TOKEN` | Sends the sign-in codes. A buyer signs in before paying, so without them nobody can buy, and `/credits` on a self-hosted server says it is not ready |
| `CREDITS_BALANCE_MAX_USD`, `CREDITS_DAILY_MAX_USD` | The most one key may hold, and the most one buyer may buy in 24 hours; a pack above either is not offered |

### The limits table

The server ships no limits of its own: how many purchases one buyer may make, which card review outcomes refuse a sale and how many sign-in codes go out an hour are yours to set, and are best kept private. Copy [`docs/example-credits-guards.json`](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/example-credits-guards.json) outside the repository, replace every placeholder (they are all `1`, which no real server wants), and name the file:

```bash
cp docs/example-credits-guards.json /etc/agent402/credits-guards.json
# edit every value, then:
CREDITS_GUARDS_FILE=/etc/agent402/credits-guards.json
```

| Section | What it bounds |
|---|---|
| `purchase` | Purchases per buyer and per network, by hour and by day, and the hold after failed payments |
| `flagged` | The Stripe review outcome types and risk levels a purchase is refused on |
| `efw` | The most, in USD per day, refunded without review after a card network's fraud warning; `0` holds every one for you |
| `badKey` | Failed credits key lookups from one client in a window |
| `mcpOAuth` | The connector's sign-in: tries per code, emails per address and per network, lockout and request sizes |
| `account` | Sign-in emails from the balance page, for the whole server and per network, by hour |

Every value ending in `Ms` is milliseconds. The boot log's `Prepaid credits` line names what is still missing, the incomplete keys of the table included, and never prints a value.

Every credits variable is in the [configuration reference](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/configuration.md).
