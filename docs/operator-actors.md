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

## The shared token and passkeys

The shared token (`AGENT402_OPERATOR_TOKEN`) keeps working until
`OPERATOR_LEGACY_TOKEN=off`. The operator view of `/api/gateway-status` reads
`operatorLegacyToken`: `off`, `in-use`, or `attention` while it is still
accepted after actors are configured.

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
