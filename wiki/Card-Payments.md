# Card payments (operator setup)

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

People without a wallet buy report products and monitors by card at `/reports` and `/monitors`; an agent can pay a card over the MPP wire on the routes that offer it. This page is for running the card side on your own server; the buyer side is in [[Reports and Monitors|Reports-and-Monitors]].

## Turning it on

| Setting | Effect |
|---|---|
| `STRIPE_SECRET_KEY` | Mounts the card front door: `/reports` checkout, `/monitors` subscriptions, `/credits` and the credits gate. Unset, none of it is mounted; the `/v1` report routes still sell over x402 and MPP |
| `STRIPE_WEBHOOK_SECRET` | Verifies the Stripe webhook at `/api/stripe/webhook` (subscription status, invoices, credits purchases, refunds and disputes). Without it the webhook answers `401` and records nothing, so a self-hosted server offers no card checkout and its boot log names this setting |
| `STRIPE_WEBHOOK_SECRET_NEXT` | A second webhook signing secret, accepted beside the first while two Stripe webhook endpoints deliver (moving the endpoint to a newer API version means adding a second endpoint, which has its own secret). Unset once the first endpoint is disabled and its secret replaced |
| `STRIPE_PROFILE_ID` | With the secret key, adds cards over the MPP wire (`stripe/charge` with Shared Payment Tokens) on the routes priced high enough to carry a card payment |
| `STRIPE_AUTOMATIC_TAX` | `true` computes Stripe Tax on report and monitor checkouts, taken out of the tax-included price (turn on Stripe Tax in the dashboard first) |
| `EMAIL_FROM` with `ZEPTOMAIL_TOKEN` or `RESEND_API_KEY` | Emails report links, monitor reports and credits keys. Without them the card pages still work and the report link is shown on the page |

## How a card charge relates to the work

A card payment is never settled before its run. Card refunds are made by a person, never on a schedule.

## Try it without a real card

Use Stripe's own test mode. No money moves, and nothing in this software imitates a payment.

1. In the Stripe dashboard switch to test mode and copy the secret key that starts with `sk_test_`. Set it as `STRIPE_SECRET_KEY`.
2. Run `stripe listen --forward-to localhost:3000/api/stripe/webhook` with the Stripe command line tool, using your server's port. It prints a signing secret that starts with `whsec_`. Set it as `STRIPE_WEBHOOK_SECRET` and restart the server.
3. Buy a report at `/reports` with the test card `4242 4242 4242 4242`, any future date and any security code.
4. Before you sell, set the live key and the signing secret of a live webhook endpoint for `/api/stripe/webhook`. A test key and a live signing secret do not work together.

Give the test server its own data folder, so test purchases are not in your live records.

Every Stripe variable is in the [configuration reference](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/configuration.md). See also [[Credits]] and [[Troubleshooting]].
