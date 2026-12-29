# Operator actors

Every caller of the operator surfaces gets a token of its own, honored only on
the routes it calls (`src/operator-actors.js`). The server holds the SHA-256
digest of each token, never the token. A token used outside its rules is
answered exactly as a request with no credential (the 404 on an operator
route, the public view of a public surface) and is counted as a wrong
credential by the guessing budget and the operator access record
(`fail-scope`, with the actor's name).

`OPERATOR_ACTOR_TOKENS` is JSON, one entry per actor:

```json
{
  "heartbeat": {
    "sha256": "<hex SHA-256 of the heartbeat token>",
    "paths": ["POST /api/status/probe", "GET /api/gateway-status"]
  }
}
```

- A rule is `<METHODS> <path>`: methods are a comma list of GET, POST, PUT,
  PATCH and DELETE (GET also covers HEAD); a path is exact, or ends in `/*` to
  cover itself and every path below it at a segment boundary. No rule covers
  every path.
- A public surface's operator view (`/api/gateway-status`, `/api/status/probe`)
  opens only for an actor whose rules list that path.
- `settle-via` is a capability, not a path: it lets the token name a
  facilitator on a paid call (`X-Agent402-Settle-Via`) and opens no route.
- `"session": true` marks a person's token: it may open a browser session at
  the sign-in form while no passkey is registered, held to the same rules.
  Every other actor is header-only automation. A person whose rules hold
  `GET,POST,PUT,PATCH,DELETE /__operator/*` is the owner.
- Rotating an actor's token (a new digest) ends that actor's browser sessions.
- One bad entry refuses the whole configuration (no actor is honored); the
  boot log names the reason, never a digest.

Each workflow reads its own Actions secret, `OPERATOR_TOKEN_<ACTOR>` (the
actor name in upper case, hyphens as underscores). `seller-ad-refund.yml` reads
two, one a job, with no fallback to the shared token: `ad-refund-check` can
only ask whether a code still stands, and `ad-refund-send`, kept in the
`refund-approval` environment alone, sends that one refund.

## Actors and their rules

| Actor | Workflow | Rules |
|---|---|---|
| ad-refund-check | seller-ad-refund.yml | POST /__operator/seller-ads/refund-check |
| ad-refund-send | seller-ad-refund.yml | POST /__operator/seller-ads/refund-send |
| brave-reconcile | brave-reconcile.yml | GET /__operator/stats |
| charged-failure-alert | charged-failure-alert.yml | GET /__operator/stats |
| credits-winddown | credits-winddown.yml | GET /__operator/wind-down.json; POST /__operator/wind-down/refunds |
| dataset-health | dataset-health.yml | GET /__operator/dataset.json |
| heartbeat | heartbeat.yml | POST /api/status/probe; GET /api/gateway-status; GET /__operator/referral.json; GET /__operator/serving-health.json; GET /__operator/mpp-reconcile.json |
| paid-canary | paid-canary.yml | POST /api/status/probe |
| ref-check | ref-check.yml | GET /__operator/referral-routes.json |
| refund-backfill | refund-backfill.yml | POST /__operator/refunds/backfill |
| refund-monitor | refund-monitor.yml | GET /__operator/refunds.json |
| refund | refund.yml | GET /__operator/refunds.json; POST /__operator/refunds/update; POST /__operator/sanctions-events; POST /__operator/lightning/refund-send |
| solana-refund-send | solana-refund-send.yml | GET /__operator/refunds.json; POST /__operator/refunds/update |
| spend | spend.yml | settle-via; POST /__operator/seller-verification |
| wish-issues | wish-issues.yml | GET /__operator/wishes.json |
| wish-reports | wish-reports.yml | GET /__operator/wishes.json |

`scripts/test-operator-actors.js` holds this table to the workflows (each one
that reads the operator token reads its own secret and has a row) and to the
server's routes (each rule names a registered route).

## Actors outside the workflows

A person or a script run by hand holds these. Each reads its own variable,
`OPERATOR_TOKEN_<ACTOR>`, from the environment of the machine it runs on (the
scripts fall back to the shared token while it is accepted,
`scripts/lib/operator-token.js`); none is an Actions secret.

| Actor | Caller | Rules |
|---|---|---|
| buyer-acknowledge | the owner, by hand (the heartbeat's buyer-wallet-trend issue) | POST /__operator/upstream-buyer/acknowledge |
| operator-read | read-only checks run by hand and scripts/operator-legacy-check.js | GET /__operator/tweet-queue.json; GET /__operator/passkeys; GET /__operator/wishes/wording.json; GET /__operator/newsletter.json; GET /__operator/seller-ads.json; GET /__operator/access-record.json; GET /__operator/stats; GET /api/gateway-status |
| scoreboard | scripts/scoreboard.js | GET /__operator/scoreboard.json |
| tweet-image | scripts/tweet-image.js | POST /__operator/tweet-images/* |
| x402scan-seed | scripts/x402scan-seed.js | POST /__operator/index/seed |

`operator-read` holds GET only: every write, and every read outside its list,
is answered as a request with no credential. `tweet-image` ends in `/*` because
the image's id is the last path segment. None of them sets `session`, so none
opens the browser console. The same suite holds this table to the server's
routes and to the three scripts.

## The shared token and passkeys

The shared token (`AGENT402_OPERATOR_TOKEN`) keeps working until
`OPERATOR_LEGACY_TOKEN=off`. The operator view of `/api/gateway-status` reads
`operatorLegacyToken`: `off`, `in-use`, or `attention` while it is still
accepted after actors are configured.

## Retiring the shared token

1. Issue. Mint one random token per actor in both tables and add its entry
   (the digest and the rules as the tables give them) to
   `OPERATOR_ACTOR_TOKENS` on the server first, in one change: one bad entry
   refuses the whole setting, so read `operatorLegacyToken.actorConfig` as
   `ok` and `actors` as the count you set before going on. Then give each
   caller its token: the Actions secret `OPERATOR_TOKEN_<ACTOR>` for a
   workflow (`OPERATOR_TOKEN_AD_REFUND_SEND` in the `refund-approval`
   environment alone), the same name in the local environment for a script
   or a person. Server first: a secret set before its digest is configured
   is a wrong credential, and a workflow that reads its own secret does not
   fall back to the shared one while that secret is set.
2. Verify each caller moved. Let every scheduled workflow run at least once
   (the least frequent one sets the wait), then
   `OPERATOR_TOKEN_OPERATOR_READ=... node scripts/operator-legacy-check.js --days 7`.
   It reads the access record's rows kept under `legacy` and the
   `operatorLegacyToken` reading, and prints how many uses of the shared
   token were recorded, by route (a write's route; the record keeps no route
   for a read) and when last. Exit 0 means none in the window. A use that
   remains is a caller without its own token, or a browser session the
   shared token opened: sign in with a passkey instead. Rows kept as
   `fail-scope` under an actor's name are a rule that is missing from its
   entry.
3. Switch. Set `OPERATOR_LEGACY_TOKEN=off` on the server and redeploy. The
   shared token, and any browser session it opened, is then answered as no
   credential; `operatorLegacyToken` reads `off`. Run the check again the
   next day: a caller that was missed now fails loudly on its own page
   instead of being counted here.
4. Roll back. Unset `OPERATOR_LEGACY_TOKEN` (or set it to anything but
   `off`) and redeploy: the shared token is accepted again at once, and
   nothing else changed.

`AGENT402_OPERATOR_TOKEN` stays set after the switch. With
`OPERATOR_LEGACY_TOKEN=off` it opens nothing, but it is still part of the key
every browser session is stored under in the shared store
(`src/server/operator-auth.js`, `opSessionKey`), a passkey's and an actor's
included: removing or changing it ends every open browser session where
sessions are shared across containers (people sign in again; the passkeys
themselves are kept), and removing it turns the operator view's
`operatorToken` flag on `/health` to false. Rollback also needs it in place.

The browser console signs in with a passkey (`src/operator-passkeys.js`,
WebAuthn bound to the configured base URL's origin, user verification
required). Once a passkey is registered, a token no longer opens a browser
session; header-token automation is unchanged. A passkey is added at
`/__operator/passkeys` while `OPERATOR_PASSKEY_ENROLL=on`, from a browser
session that already holds the whole console (the shared token's, the
owner's or a passkey's; a scoped person's session is refused, so enrolling
never widens a scope), and removed only from a passkey session. A correct
passkey sign-in spends none of the sign-in failure budget; a refused one does. Every enrollment, removal,
sign-in and refused sign-in is kept in the operator access record for 90 days.
