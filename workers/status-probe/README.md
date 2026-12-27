# status-probe

Cloudflare Worker that observes `agent402.tools` from outside production every
5 minutes and records the result on `POST /api/status/probe`, which is what
`/status` renders.

## Why

`/status` is only as trustworthy as its observer, and the observer used to be a
single GitHub Actions schedule. GitHub delivers a `*/15` cron **roughly once an
hour** (measured 2026-07-27: 60-72 minute gaps, plus one 3.3 hour stall). The
staleness threshold for these components is 45 minutes, so a completely healthy
production kept reporting "degraded" simply because nobody was looking.

The heartbeat now re-probes several times within each run, which handles routine
throttling. This Worker handles the case that cannot fix: GitHub not running at
all. Cloudflare cron is a separate scheduler on separate infrastructure, so a
GitHub incident and a Cloudflare incident are not the same event.

## What it checks

`api` (health), `catalog` (route count above the floor), `mcp` (connector
handshake), `paywall` (an unpaid call still 402s), `rails` (Base still in the
402 offer), and `paid-call` (the proof-of-work path end to end: challenge,
solve, call `/api/hash`, check the answer is the hash of what it sent).

The paid-call check walks a low-difficulty **probe** challenge, not the one a
buyer is issued: its difficulty, TTL and token shape all differ. The GitHub
heartbeat walks the buyer's. Because the two paths differ, `/status` judges
paid-call per observer rather than by the newest row: a failure either one
records stands until that same observer sees the path work again, or its own
reading goes stale (45 minutes for this Worker, 3 hours for the heartbeat). So
this Worker's success every 5 minutes cannot clear a failure only the buyer's
path has (`stateFromSources` in `src/status-store.js`).

The paid-call check does **not** use `POW_SECRET`. The heartbeat marks its call
as internal with an `X-Heartbeat-Token` minted from that secret, and copying it
to a second platform widens what a leak here could forge. Instead the Worker
presents `STATUS_PROBE_TOKEN` (the credential it already holds) as
`X-Operator-Token` when it asks for the challenge. For the `hash` slug only, the
server then issues a 4-bit challenge (16 hashes expected) whose signed token is
marked as the probe's, and books the call it unlocks as internal exactly like
the heartbeat's, so these calls never count as outside free-tier demand. The
token opens nothing else: no other slug, no paid route, no operator surface
(`scripts/test-status-probe-pow.js`).

The Worker is sized to the tightest Workers limits (10 ms of CPU, 50
subrequests per invocation):

- It refuses to solve any challenge above 4 bits. A normal free-tier challenge is
  16 bits and would blow the CPU limit, killing the whole run. That is what a
  server without `STATUS_PROBE_TOKEN`, or one that predates the probe challenge,
  hands back, so the check is then reported as **not observed** (logged, nothing
  recorded) rather than as an outage.
- A solve stops after 256 hashes (16x the expected count); that rare case is
  also "not observed".
- Measured 2026-09-28: `crypto.subtle.digest` costs about 2.5-4.5 us of CPU per
  hash in workerd and about 10 us in Node, so the expected solve is about
  0.05 ms and the hard cap about 1.1 ms (2.6 ms at Node's cost).
- The paid-call adds two subrequests per attempt; the worst possible run
  (retry, a budget re-read on both attempts, alarms opening and closing) is 40,
  pinned in `scripts/test-status-probe-worker.js`. A run that opens an alarm
  first reads the issues closed in the last seven days (one subrequest, taken
  from the write budget) and reopens the alarm's own one instead of filing a
  new number (`src/reopen-window.js`, the rule the workflows read through
  `scripts/check-issue.js`). A reopen starts only with room for the create that
  replaces it if it fails, and a failed one is charged both writes.
- Before it files a new issue, a run reads the open issues again (one read a
  run, taken from the write budget whenever something may open): an issue the
  workflows opened or reopened under the check's title after the run read its
  list gets one comment with the fixed text instead of a second number.
- The open-issue list is read per author on GitHub's side (the Worker's own
  login, then the workflow bot), page by page, at most four reads a run; every
  read past the first comes out of the write budget, and a list longer than
  four pages skips the alarms for that run rather than act on a partial view.
- One read a run asks when `scheduled-checks.yml` last succeeded. That workflow
  starts the scheduled checks GitHub drops; more than 12 hours without a
  success opens `Scheduled check needs review: scheduled-runs-clock`. A read
  that fails is logged and neither opens nor closes it.

## Deploy

A push to `main` that touches `workers/status-probe/**` deploys it
(`.github/workflows/deploy-status-probe.yml`), then verifies the running Worker
against production. By hand:

```sh
cd workers/status-probe
wrangler secret put STATUS_PROBE_TOKEN   # same value as STATUS_PROBE_TOKEN on Railway
wrangler deploy
```

Verify it end to end (should return `"recorded": true`, and
`"paidCall": {"observed": true}` once the server carries the probe challenge and
the same `STATUS_PROBE_TOKEN`):

```sh
curl -s -X POST https://agent402-status-probe.<your-subdomain>.workers.dev/run \
  -H "X-Operator-Token: $STATUS_PROBE_TOKEN" | jq '.recorded, .paidCall'
```

Then confirm the observation landed:

```sh
curl -s https://agent402.tools/api/status | jq '.components[] | select(.key=="paid-call") | .current'
```

## Secrets

The Worker holds two secrets (and an optional third, below): `STATUS_PROBE_TOKEN`, which writes to
`POST /api/status/probe`, and an optional `GITHUB_ISSUES_TOKEN`
(`Issues: write` on this repository only) for opening and closing its own
status issues. It cannot start workflows. `/run` and `/verify` accept
`STATUS_PROBE_TOKEN` only (compared in constant time); the root operator
token is not read.

A third, optional secret turns on a push channel: `ALERT_WEBHOOK_URL`, an
https address the owner supplies (a chat or paging service's incoming
webhook). Unset, nothing is sent. Set, a run that opens or closes the
availability issue (production not answering) or a money check's issue
(`MONEY_CHECKS` in `src/push-alert.js`: refunds, reconciliation, settlements,
spend ceilings, wallets that run dry) sends one JSON POST:

```json
{ "source": "agent402-status-probe", "at": "<time>", "text": "Agent402: production is not answering.",
  "content": "<the same line>", "events": [{ "event": "opened", "check": "availability", "kind": "production-down" }],
  "issues": "https://github.com/<owner>/<repo>/issues" }
```

The body is fixed words, the check names, the event and the time. It holds
no reading's detail, no amount, no address, no buyer and no token; the detail
stays in this Worker's log and on the operator surfaces. One POST a run at
most, taken from the issue-write budget, so the worst run makes the same
number of subrequests. A receiver that fails, redirects or hangs (5 s) is
logged by status only, never by address, and changes nothing else: the issue
is still the record. An alarm pushes when its issue opens and when it closes,
not while it stays open. It needs `GITHUB_ISSUES_TOKEN`, since the issue is
what tells a new alarm from one already known.

```sh
wrangler secret put ALERT_WEBHOOK_URL   # optional; delete the secret to turn it off
```

An open issue counts as an alarm only when the account that
`GITHUB_ISSUES_TOKEN` belongs to opened it, or the Actions bot did
(`heartbeat.yml` opens issues under the same titles). The Worker learns
its own account from `GET /user` once per isolate; set the optional
`GITHUB_ISSUES_LOGIN` var to name it and skip that read. An issue anyone
else opens under an alarm title is neither closed nor taken as an open
alarm.

Verify the Worker with the probe token, not the operator token:

```sh
curl -s -X POST https://<worker>/run -H "X-Operator-Token: $STATUS_PROBE_TOKEN" | jq .alarms
```

