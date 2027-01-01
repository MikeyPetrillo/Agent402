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
| `iat` | When it was issued: a date string, such as `2026-12-31T00:00:00.000Z` (a signed offer's `iat` is a number of seconds) |

Where it rides:

- a paid answer's `Agent402-Receipt` response header;
- a streamed answer's final `: agent402-receipt <receipt>` comment line;
- a route-and-execute answer that bought from an outside seller: the
  `receipt.purchaseReceipt` field, a receipt of that purchase (`rail`
  `router-purchase`, the seller URL paid, the seller's price, the chain and
  the settlement transaction), whose `responseSha256` is the sha256 of
  `JSON.stringify(answer.result)`.

## Try it on the sample

The package holds a sample receipt, the answer it signs and the sample's own
public key, so you can see a check pass before you have paid for anything:

```bash
npm install agent402-receipt-verify
cd node_modules/agent402-receipt-verify/sample
npx agent402-receipt-verify check "$(cat receipt.txt)" --keys sample-keys.json --body answer.json
```

It is a sample only. No call was made and nothing was paid. Its key
(`sample-not-agent402`) was made for this file, is not an Agent402 key and
signs nothing else, so against the keys you pin from a server the sample is
refused with `unknown_kid`. Never use `sample-keys.json` to check a real receipt.

## Pin the keys once

```bash
npx agent402-receipt-verify pin
# pinned 1 key(s) from https://agent402.tools/.well-known/agent402-receipt-key.json to agent402-receipt-keys.json
```

The pin file holds every published key, the current one and each retired one,
so a receipt signed under an earlier key keeps verifying after a rotation. A
check run before there is a pin file says which `pin` command to run.

## Check a receipt offline

```bash
npx agent402-receipt-verify check "<receipt>" --keys agent402-receipt-keys.json --body answer.json
```

Exit code 0 when valid, 1 when invalid (the reason is printed), 2 on a usage
error. An option with no value, an empty value or an unknown name is a usage
error, and so is any other argument that starts with a dash, or one argument
more than the command takes, so a check you asked for is never left out. The
error names an option it does not know when that is letters and hyphens, up to
40 characters; any other text is not printed, since it may be a key. A file whose name starts with a dash is written `./-name`. `check --help` prints the
usage and exits 2, as the other `check` commands do: only a receipt that was
checked exits 0.

From code:

```js
import { fetchAndPin, verifyReceipt, refreshPin } from "agent402-receipt-verify";

const pin = await fetchAndPin();              // once; store it
const v = verifyReceipt(receipt, { keys: pin, body: answerText });
// { valid: true, reason: null, kid, record, checks: { signature, keyValidAtIssue, response } }
```

`verifyReceipt` also takes `bodySha256` (the answer's digest) and `request`
(`{ method, path, body }`, checked against `requestSha256`). Every value you
give is checked, an empty one too; only `null` and `undefined` mean not given.

| `reason` | Meaning |
|---|---|
| `not_a_receipt`, `not_a_compact_jws`, `unreadable` | The value is not a receipt |
| `unexpected_header`, `unexpected_record` | Not an Agent402 receipt of this version |
| `unknown_kid` | The pinned keys do not hold the key it names |
| `bad_signature` | The signature does not verify: the receipt was altered |
| `iat_not_a_date` | The `iat` is not a date string |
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
`agent402-offer+jws`) over the resource, the method, `iat` and `exp` (numbers, in
seconds since 1970), and one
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

## Check a receipt against the daily receipt log

A server that runs a receipt log answers `GET /api/receipt-log` (a server
that does not answers 404 there). When a paid answer comes with a signed
receipt, the server adds its hash to that UTC day's log. A daily job publishes
one short value for the day, the root: as a dated file on the
`receipt-log-data` branch of the public repository and, for a day that has a
chain record beside its file, in a transaction on Base. The root is made from
the receipts it logged that day. A saved proof shows
that your receipt was in the set behind that root. It does not show that the
answer was right, or that no receipt was left out. You check it with no
request to the server:

1. Pin the keys once (`agent402-receipt-verify pin`), as above.
2. After the receipt's UTC day is over, ask for its proof once and save the
   answer beside the receipt: `POST /api/receipt-log/proof` with
   `{ "receipt": "..." }`. Only the holder of a receipt can ask; the proof
   names no other receipt and no buyer. The data a proof is made from is kept
   for 400 days and then deleted, and a saved proof still checks against the
   published root.
3. Read the day's root yourself, from the repository, the chain, or both.
4. Check both offline, on any later day.

```bash
# The root from the repository entry and, with --rpc and a chain record for
# that day, from the chain too, through any node you choose. The command
# fails when the two places name different roots.
npx agent402-receipt-verify read-root --day 2026-12-28 --rpc https://your-node.example

# The receipt, the saved proof and that root. Nothing is sent anywhere.
npx agent402-receipt-verify check-inclusion "<receipt>" --proof proof.json --root <root>
# or with the repository entry file in place of --root:
npx agent402-receipt-verify check-inclusion "<receipt>" --proof proof.json --entry 2026-12-28.json
```

```js
import { loadPin, verifyInclusion, readRoot } from "agent402-receipt-verify";

const { root } = await readRoot({ day: "2026-12-28", rpcUrl });   // rpcUrl: a node you choose, optional
const v = verifyInclusion(receipt, { keys: loadPin("agent402-receipt-keys.json"), proof, root });
// { valid, reason, detail, day, root, carriedDays, receipt }
```

The daily job can be late, and after a long outage a day may not appear in
the repository at all; `read-root` says so when the entry is not there. Its
answer also says when a day has no chain record (`this day has no chain
record`) or when that record could not be read (`the chain record answered
<status>`). Nothing in
the check depends on when in the day a root was published.

**The receipt must be the text as issued.** The same receipt written another
way (padding added, spaces around it, unused bits changed in its encoding) is
refused with `not_a_compact_jws`.

**Reading the root from the chain by hand.** The file `<day>.chain.json`
beside a day's entry names the transaction and the sending address. Ask a
node for the transaction (`eth_getTransactionByHash`): `from` and `to` must
both be that address, and `input`, read as UTF-8 text, is
`agent402-receipt-log:v1:<day>:<root>`. Ask for its receipt
(`eth_getTransactionReceipt`): `status` must be `0x1` and it must be in a
block. `readRootFromChain({ rpcUrl, tx, from })` does exactly this.

**The rules a proof is checked by** (version 1, H = SHA-256): the leaf is
`H(0x00 || "agent402-receipt-log/v1/leaf" || 0x00 || day || H(receipt))`; a
proof is a place (`index`) and exactly 22 sibling hashes, bottom up; at step
k the sibling goes on the left when bit k of the index is 1, and each step is
`H(0x01 || left || right)`; the day root is
`H(0x03 || "agent402-receipt-log/v1/day" || 0x00 || day || the last hash)`.
Every proof has the same length, whatever the day held.

## Without the package

`POST https://agent402.tools/api/receipts/verify` with `{ "receipt": "..." }`
(optionally `body` or `bodySha256`, and `request`) answers the same verdict,
free. `POST https://agent402.tools/api/offers/verify` with `{ "offer": "..." }`
(optionally `method`, `resource`, `accept`, `paymentRequired`) does the same
for an offer.

## License

MIT, Havok Holdings LLC.
