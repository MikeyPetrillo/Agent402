# agent402-receipt-verify

Check an Agent402 signed receipt offline. A receipt proves that a paid call
happened: which route, which request, which answer, at what price, on which
rail and chain, and the settlement transaction. You check it against the
server's published public keys, fetched once and pinned, with no further
network access and nothing to trust but the signature.

Zero dependencies (Node.js 22 or later, `node:crypto`).

## What a receipt is

A compact JWS (RFC 7515), `alg` EdDSA over Ed25519, `typ`
`agent402-receipt+jws`, whose protected header names the key id (`kid`) and
whose payload is the receipt record:

| Field | Meaning |
|---|---|
| `method`, `path`, `slug` | The call that was paid for |
| `requestSha256` | sha256 of `"<METHOD> <path>[?query]\n"` then the JSON request body (`-` for none) |
| `responseSha256` | sha256 of the answer bytes |
| `priceUsd`, `rail`, `network` | What was paid, over which rail, on which chain |
| `payer`, `settlement` | The paying wallet (when one signed) and the settlement transaction |
| `payTo` | The address the payment paid; absent for a card, credits or Lightning payment, and on receipts signed before the field was added |
| `iat` | When it was issued |

Where it rides:

- a paid answer's `Agent402-Receipt` response header;
- a streamed answer's final `: agent402-receipt <receipt>` comment line;
- a route-and-execute answer that bought from an outside seller: the
  `receipt.purchaseReceipt` field, a receipt of that purchase (`rail`
  `router-purchase`, the seller URL paid, the seller's price, the chain and
  the settlement transaction), whose `responseSha256` is the sha256 of
  `JSON.stringify(answer.result)`.

## Pin the keys once

```bash
npx agent402-receipt-verify pin
# pinned 1 key(s) from https://agent402.tools/.well-known/agent402-receipt-key.json to agent402-receipt-keys.json
```

The pin file holds every published key, the current one and each retired one,
so a receipt signed under an earlier key keeps verifying after a rotation.

## Check a receipt offline

```bash
npx agent402-receipt-verify check "<receipt>" --keys agent402-receipt-keys.json --body answer.json
```

Exit code 0 when valid, 1 when invalid (the reason is printed), 2 on a usage
error.

From code:

```js
import { fetchAndPin, verifyReceipt, refreshPin } from "agent402-receipt-verify";

const pin = await fetchAndPin();              // once; store it
const v = verifyReceipt(receipt, { keys: pin, body: answerText });
// { valid: true, reason: null, kid, record, checks: { signature, keyValidAtIssue, response } }
```

`verifyReceipt` also takes `bodySha256` (the answer's digest) and `request`
(`{ method, path, body }`, checked against `requestSha256`).

| `reason` | Meaning |
|---|---|
| `not_a_receipt`, `not_a_compact_jws`, `unreadable` | The value is not a receipt |
| `unexpected_header`, `unexpected_record` | Not an Agent402 receipt of this version |
| `unknown_kid` | The pinned keys do not hold the key it names |
| `bad_signature` | The signature does not verify: the receipt was altered |
| `key_not_valid_at_issue` | Issued outside the key's validity window |
| `response_mismatch`, `request_mismatch` | The answer or request given is not the one it signs |

## Check a whole spend report

A spend report is the JSON answer of
[`POST /api/audit-report`](https://agent402.tools/tools/audit-report): one
wallet's paid calls, with the receipt kept for each. Save the answer to a file
and check it, with no network and no wallet:

```bash
npx agent402-receipt-verify check-report report.json --keys agent402-receipt-keys.json
```

```
AS SIGNED, NOT ALL PROVEN: the report is as signed; what no receipt proves is listed below.
Wallet 0xb0b0000000000000000000000000000000000b0b, 2026-10-01T00:00:00.000Z to 2026-11-01T00:00:00.000Z
Claimed: 2 calls, $0.006. Proven by receipts: 1 call, $0.005.

By day (UTC)
  2026-10-02: 1 call, $0.001 (0 with a receipt, $0)
  2026-10-03: 1 call, $0.005 (1 with a receipt, $0.005)

By route
  POST /api/hash: 1 call, $0.001 (0 with a receipt, $0)
  POST /api/my-usage: 1 call, $0.005 (1 with a receipt, $0.005)

Not proven by a receipt
  no_receipt (1 call, $0.001): The call has no receipt in the report.
```

It checks that the report is the one its summary receipt signed, that every
call's receipt verifies and describes that call, that no call is counted twice,
and that the totals are the sum of the calls. Give every page of a long report
at once. `--json` prints the full verdict.

Exit code 0 when every call is proven, 1 when the report is not valid (the
problems are listed), 2 on a usage error, 3 when it is as signed but holds
something no receipt proves.

From code, `verifyReport(answer, { keys: pin })` returns the same verdict;
`answer` is the parsed JSON, or an array of pages. `REPORT_REASONS` words each
finding.

Not checked: the settlements themselves, which can be read on their networks,
the network's name, and the price quoted ahead of a metered call. For a CSV
report, use `check` with the `Agent402-Audit-Summary` header and
`--body report.csv`.

## Refresh a pin

`refreshPin(pinned, document)` adds the key ids a newer document publishes and
keeps every pinned one. A pinned key id whose key bytes differ in the newer
document is refused with an error, so a replaced key never stands in for a
pinned one.

## Check a signed offer

When the server signs offers, a JSON 402 on a direct route that carries `PAYMENT-REQUIRED` also
carries `signedOffer` in its JSON body: a compact JWS (EdDSA, Ed25519, typ
`agent402-offer+jws`) over the resource, the method, `iat` and `exp`, and one
digest per x402 accept (`acceptDigest`: scheme, network, asset, payTo,
amount), with each accept's payment window (`maxTimeoutSeconds`) beside it on
offers signed since that field was added. The offer keys are their own key set, published at
`/.well-known/agent402-offer-jwks.json`: pin them in a file of their own, under
the same rules as the receipt keys (`refreshPin` keeps every pinned key id and
refuses changed key bytes).

```sh
npx agent402-receipt-verify pin --keys-url https://agent402.tools/.well-known/agent402-offer-jwks.json --out agent402-offer-keys.json
npx agent402-receipt-verify check-offer "<offer>" --keys agent402-offer-keys.json --method POST
```

```js
import { fetchAndPin, verifyOffer, DEFAULT_OFFER_KEYS_URL } from "agent402-receipt-verify";

const offerPin = await fetchAndPin(DEFAULT_OFFER_KEYS_URL);
const v = verifyOffer(offer, { keys: offerPin, method: "POST", paymentRequired, accept });
// { valid, reason, detail, kid, record, checks: { signature, keyValidAtIssue, notExpired, issued, method, resource, accept, accepts } }
```

Beyond the receipt reasons, an offer is refused as `expired` or
`not_yet_valid` (30 seconds of clock skew either side, `clockSkewSeconds`),
`method_mismatch`, `resource_mismatch`, `resource_missing` (a
`paymentRequired` that names no resource), `accept_not_in_offer` (an accept
whose scheme, network, asset, payTo or amount differs from every one the
server signed), `amount_fields_disagree` (an accept whose `amount` and
`maxAmountRequired` both appear and differ), `binding_unreadable` (a
`method`, `resource`, `accept` or `paymentRequired` that was supplied but is
not of its type, or an unreadable `maxTimeoutSeconds`), or `timeout_too_long`.
`OFFER_REASONS` words each one.

The accept digest does not cover `maxTimeoutSeconds`, the payment window. An
accept that asks for more than a day (a week and an hour for a Circle Gateway
batched accept, `extra.name` `GatewayWalletBatched`) is refused as
`timeout_too_long`; when the offer also signs each accept's window (the
record's `maxTimeoutSeconds` list), an accept that asks for more than its
signed window is refused the same way. Where two accepts share a digest, a
`paymentRequired` that holds the signed list in full and in order is held
position by position; a single `accept` or a shortened list is held to the
shortest window signed for that digest.

## Without the package

`POST https://agent402.tools/api/receipts/verify` with `{ "receipt": "..." }`
(optionally `body` or `bodySha256`, and `request`) answers the same verdict,
free. `POST https://agent402.tools/api/offers/verify` with `{ "offer": "..." }`
(optionally `method`, `resource`, `accept`, `paymentRequired`) does the same
for an offer.

## License

MIT, Havok Holdings LLC.
