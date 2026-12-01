# agent402-receipt-verify

Check an Agent402 signed receipt offline. A receipt proves that a paid call
happened: which route, which request, which answer, at what price, on which
rail and chain, and the settlement transaction. You check it against the
server's published public keys, fetched once and pinned, with no further
network access and nothing to trust but the signature.

Zero dependencies (Node 18 or later, `node:crypto`).

## What a receipt is

A compact JWS (RFC 7515), `alg` EdDSA over Ed25519, `typ`
`agent402-receipt+jws`, whose protected header names the key id (`kid`) and
whose payload is the receipt record:

| Field | Meaning |
|---|---|
| `method`, `path`, `slug` | The call that was paid for |
| `requestSha256` | sha256 of `"<METHOD> <path>\n"` then the JSON request body (`-` for none) |
| `responseSha256` | sha256 of the answer bytes |
| `priceUsd`, `rail`, `network` | What was paid, over which rail, on which chain |
| `payer`, `settlement` | The paying wallet (when one signed) and the settlement transaction |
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

## Refresh a pin

`refreshPin(pinned, document)` adds the key ids a newer document publishes and
keeps every pinned one. A pinned key id whose key bytes differ in the newer
document is refused with an error, so a replaced key never stands in for a
pinned one.

## Without the package

`POST https://agent402.tools/api/receipts/verify` with `{ "receipt": "..." }`
(optionally `body` or `bodySha256`, and `request`) answers the same verdict,
free.

## License

MIT, Havok Holdings LLC.
