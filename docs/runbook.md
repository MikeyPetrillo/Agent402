# Operator runbook

Procedures for running the hosted service from this repository. Every value named here (keys,
tokens, addresses, limits) is set on the host or as a GitHub Actions secret or variable and is never
written into the repository. The configuration reference is [configuration.md](configuration.md);
the security mapping is [security-checklist.md](security-checklist.md); deeper subsystem rules
live in `.claude/rules/`.

## Ship a change

1. Work on the development branch and commit with `[test]` in the subject line (never `[deploy]`
   on that branch: `main` is the branch the host deploys from).
2. Push and open a draft pull request. Every push to the development branch runs every test lane
   in `.github/workflows/deploy.yml`; read the push-event run, not the pull-request-event run.
3. Merge only with `scripts/merge-on-green.sh <pr>`: it requires a push-event run with every
   required check green on the tested commit, a clean Snare block and the other five reviews
   recorded for that commit (`scripts/lib/required-reviews.js`), and merges pinned to it.
4. A merge to `main` tests and deploys. A run on `main` is never canceled by a newer push; a
   second merge's run waits for the first.
5. Verify the release: `GET /health` reports the new build in `meta.build`, and
   `GET /api/gateway-status` reads its normal words. The deploy job also validates the Bazaar
   listing against production after the release.
6. A merge is not a package release: compare `npm view <package> version` with the local
   `package.json` and release packages with a `[publish]` commit on `main`.

## Roll back

What happens with no one acting: the deploy job waits for the new build to be live, then verifies
it (`/health` answers, an unpaid call answers 402, the catalog and the connector read right). A
build that fails to build or start ends as failed on the host, the previous build keeps serving,
and the job says so. A build that goes live and then fails verification stays live: the job turns red, its
summary names the build that served before, and nothing is rolled back for you. Rolling back is
the drill below.

1. Print the plan (it reads the public `/health` and the deploy runs, and runs nothing):
   `node scripts/rollback-plan.js`. It names the build serving now, the build before it, and the
   exact commands for both routes with the commits filled in.
2. Read the rule file for any subsystem the range touched: `.claude/rules/ops.md` and
   `.claude/rules/payments.md` record, per change, what a rollback past it leaves behind (an
   alarm issue to close by hand, a document an older build ignores, a cap window per build).
   Free seller ads: a build older than 2.29.15 does not know them, and books a refund nobody is
   owed when one ends. Before going back past it, set `SELLER_ADS=closing` on the host, wait for
   `/health`, and let every free ad end (running or waiting, `/__operator/seller-ads.json`). The
   plan prints this first, and exits 2 while a free ad runs.
3. Pick the route.
   - Route A, redeploy the previous build on the host (minutes). The plan prints the call the
     deploy job itself makes, with the previous commit:
     `curl -s -X POST https://backboard.railway.app/graphql/v2 ... serviceInstanceDeployV2(environmentId, serviceId, commitSha: <previous commit>)`
     with the host token and the two ids filled from the host. The host's dashboard does the same
     from the service's deployment list. `main` is unchanged, so a variable write on the host or
     any merge deploys `main`'s head again: write no variable and merge nothing until route B
     has landed or the fix has.
   - Route B, revert and ship it through the normal flow (a revert is reviewed and tested like any
     change): `git revert --no-edit -m 1 <merge commit>` on the development branch, push, the
     draft pull request, `scripts/merge-on-green.sh <pr>`.
4. Roll back the server before, or together with, the status Worker (`workers/status-probe`), never
   the Worker alone: an older Worker misreads newer refusal words.
5. Check, in this order:
   - `curl -s https://agent402.tools/health | jq -r .meta.build` names the previous build (route
     A) or the revert's commit (route B);
   - `curl -s https://agent402.tools/api/gateway-status | jq .` reads its normal words;
   - an unpaid `POST /api/extract` answers 402;
   - combined credits balances (records with `combinedFrom`), when the previous build does not know them
     (no `src/credits-combine.js`): the balances themselves read right, but that build ignores how much of
     each payment was spent before the combine. Check every refund it makes on a combined balance by hand
     against each payment's unspent part, and expect apps connected to a moved balance to stop paying until
     the newer build is back;
   - no new alarm issue after two runs of the status Worker (10 minutes), and the next heartbeat
     run is green.
6. Write the date below.

Exercise this once a quarter on a quiet day with a change that is safe to take back (route A to
the previous build, the checks, then route A forward to `main`'s head).

Last exercised: (date, route, from build, to build, minutes until `/health` named it)

## Change a setting

- A variable write on the host redeploys `main`'s head. Set a variable that a pending change needs
  with the host's skip-deploys option ahead of the merge, or right after a merge lands; never
  during a CI run.
- After any write, re-read `/health` (`meta.build`) and the status words.
- A new variable the code reads gets its purpose line in `docs/configuration.json` and a
  regenerated `docs/configuration.md` (`node scripts/gen-config-reference.js --write`) in the same
  change.

## Rotate a key

1. Create the new credential at its issuer. Keep the old one valid until step 4.
2. Set the new value on the host (skip-deploys when a merge is pending), and in the matching
   GitHub Actions secret when a workflow reads the same credential.
3. Redeploy (or let the next merge deploy) and confirm the boot log and `/health`: a key the server
   cannot parse is refused at boot with the reason, never the value.
4. Revoke the old credential at its issuer.
5. A signing key with published public keys (signed receipts) rotates by adding a new key id;
   the old public key stays published (`RECEIPT_RETIRED_KEYS`; `RECEIPT_PQ_RETIRED_KEYS` for the
   post-quantum one) so earlier receipts still verify.
6. The upstream cost table rotates the same way: edit the private copy, then update both the host
   variable and the Actions secret; the boot log fingerprint shows whether production matches.

## Contain a leaked operator credential

1. The page is a mail to the security mailbox, never a public issue. Read `unexpected` and the rows on
   `/__operator/access-record.json`: which credential, when, from which country, what it wrote.
2. Not you: give that credential a new value (an actor's digest in `OPERATOR_ACTOR_TOKENS`; the
   shared `AGENT402_OPERATOR_TOKEN` only while `OPERATOR_LEGACY_TOKEN` is not `off`, and once it is
   `off` the shared token opens nothing) and redeploy. The old token and every browser session it opened end
   when the new build serves. A passkey is removed on `/__operator/passkeys`, which ends its
   sessions at once.
3. Set the matching Actions secret in the same step, or the workflows page next.
4. A spending key may have been in reach: set `SIGNING_HALTED=1` in the same redeploy.
5. Read the old token as refused (404) and the new one as accepted before closing.

## End one buyer's access

`POST /__operator/credits/end-access` with `{"keyId":"<12 characters>"}` or `{"email":"..."}` ends
every connector grant and balance page session of that account, on every key, with the sign-in codes
and links already mailed. Keys and balance are untouched, so the buyer signs in again; stop a key
with `POST /__operator/credits/disable`. It is kept on `/__operator/sign-in-record.json` as
`account-access-ended`.

## Send a newsletter issue

Off until `NEWSLETTER=on` with `NEWSLETTER_FROM` (its own sender, on a domain verified at the mail provider; without it mail comes from `EMAIL_FROM`), `RESEND_API_KEY`, `COMPANY_POSTAL_ADDRESS` and
`NEWSLETTER_SECRET` set (`/__operator/newsletter.json` lists what is missing). It goes out about once a week; a week can be skipped. Every issue needs the owner's yes.

1. `POST /__operator/newsletter/draft-from-changelog` starts a draft from the changelog entries since
   the last issue sent (the last seven days the first time). It answers `ok: false` when nothing is new.
2. Edit it: `POST /__operator/newsletter/draft` with `{"id","subject","body"}`. The body takes
   paragraphs, `## ` headings, `- ` lists, `**bold**` and `[words](https://link)`.
   Say what agents look for in our own words: an issue never quotes a request. The preview lists
   `problems` when the text repeats one from the demand board, and such an issue is not sent.
3. Read it at `GET /__operator/newsletter/issue?id=<id>&html=1`, and mail one test:
   `POST /__operator/newsletter/test` with `{"id","to"}`.
4. With the owner's yes to that exact text, `POST /__operator/newsletter/send` with
   `{"id","confirm":"<code>"}`. The code is in the preview and changes with any edit, so an older yes
   sends nothing.
5. `GET /__operator/newsletter.json` counts sent, refused, waiting and unknown. A restart goes on by
   itself and mails nobody twice. `POST /__operator/newsletter/pause` stops it; the same send call
   goes on. At most `NEWSLETTER_DAILY_MAX` emails (60) leave in a UTC day, the rest the next day:
   raise it only when the provider's plan allows more, since receipts share the quota.

The same view shows `confirmLine` (signups waiting for their link, the places, and the days to clear
it), `issueDays` (how long one issue takes at the current list size) and `warnings`, one past five
days. On a paid mail plan raise `NEWSLETTER_DAILY_MAX` and `NEWSLETTER_CONFIRM_DAILY_MAX`.

Someone who pressed "Don't email me again" and later asks us in writing, from that address, to get
the news: `POST /__operator/newsletter/lift-stop` with `{"email"}`. It only lifts the block; they
then sign up on the form themselves.

To end the newsletter, turn the switch off and leave `NEWSLETTER_SECRET` set, so unsubscribe links go
on working. The list is deleted within 30 days (`deletesListAt`), and /privacy describes it until then.
Keep `EMAIL_FROM` and the other settings while the switch is on: only the switch starts that clock.

### Change `NEWSLETTER_SECRET`

The secret signs the links in mail already sent and makes the codes kept for people who asked not to
be mailed, for the newsletter and for the weekly seller note. Change it only like this:

1. In the same change, set `NEWSLETTER_SECRET_PREVIOUS` to the old value and `NEWSLETTER_SECRET` to
   the new one. Links and codes made with either are then honored. A code is rewritten under the new
   secret when its address is next seen, and new links and codes use the new one.
2. Read `suppressionKeys` in `/__operator/newsletter.json` and `/__operator/seller-weekly-note.json`.
   `ok: true` means every stored code was made with a secret set here. `ok: false` (with a line in
   `warnings`) means `otherKey` stored codes were made with a secret that is not set: while that is so,
   the list takes no new signup (the form answers as usual and sends nothing), so nobody who opted out
   can be mailed. The fix is to set `NEWSLETTER_SECRET_PREVIOUS` to the value the secret had before.
3. Keep `NEWSLETTER_SECRET_PREVIOUS` set until `suppressionKeys.previousKey` reads 0 on both lists.
   It counts the stored codes still under the old secret, and while it is above 0 `warnings` carries
   "Previous secret still needed: N code(s)". That line is a notice, not a fault: signups are taken.
   Removing the previous value while the count is above 0 stops signups (step 2).
4. Expect the count to fall slowly, and perhaps never to 0. A code is rewritten only when its address
   comes back to the form, and a "Don't email me again" code does not expire. An old "Don't email me
   again" link pressed when no signup is on file is stored under the old key id too: the link carries
   only the old code, and the code under the new secret cannot be made without the address. The weekly
   note's per-mailbox codes leave on their own 30 days after their last confirm email.

Only one previous secret is kept. Do not change the secret a second time while codes under the first
old one remain, or those can no longer be checked and signups stop until it is set back.
`scripts/erase-subject.js` needs the same two settings to find a weekly note code or a newsletter
do-not-mail code; without them it says NOT CHECKED and fails.

## Pages and the issues they open

Production is watched from outside: `heartbeat.yml` on a schedule and the status Worker
(`workers/status-probe`). Each opens one GitHub issue per alarm title and closes it on recovery;
no open alarm issue means healthy. A page means:

| Page | First reads |
| --- | --- |
| Production down | `/health`, the host's deployment logs, the last merge |
| A status word on `/api/gateway-status` (every word has a pager) | The word's rule in `.claude/rules/ops.md`; the operator view of the same surface, read with an actor token whose rules list it (`operator-read`, `docs/operator-actors.md`) |
| Refunds owed (`refundsOwed=owed`) | The refund section below |
| A wallet or signer below its low-water mark | Fund it from the operator's treasury process; the page closes on the next read above the mark |
| Bazaar listing invalid or a route missing | `node scripts/bazaar-validate.js` (read-only); `bazaar-presence.yml` buys a missing route once within its cap |
| Security advisory in triage too long | The repository's Security tab |
| Model drift | `model-drift.yml` output (redacted); a cost table edit, not a code change |

Issues are the record, and they reach a person only as fast as that person reads GitHub. For
production down and the money checks, the status Worker can also push: set its optional secret
`ALERT_WEBHOOK_URL` (`wrangler secret put ALERT_WEBHOOK_URL` in `workers/status-probe`) to an https
incoming-webhook address of a chat or paging service. Unset, nothing is sent. The push says which
check opened or closed and when, never a reading, an amount, an address or a buyer
(`workers/status-probe/README.md`). The scheduled workflow runs hours apart in practice, so an alarm
only `heartbeat.yml` raises (the rail offer, listing validation, the canary wallet, the facilitator
allowance and metering watches, serving health, advisories and dependency alerts, the served
package version) is not pushed and is hours late.

Never write an alarm off as noise: trace it to its cause before closing anything by hand.

## Refunds

A charged call that failed is recorded as a debt (`src/refund-ledger.js`) and repaid only after
on-chain proof of the payment (`src/payment-verify.js`).

1. Dispatch `refund.yml` as a dry run (the default). Read the plan: each debt, its proof and its
   amount against the per-refund, per-run and per-payer caps in `scripts/refund-run.js`.
2. The live run, which sends money, is started by the owner after reading the dry run.
3. Confirm `refundsOwed` returns to `ok` on `/api/gateway-status`; the page then closes.

A seller ad's refund is approved from the daily mail: open its link, tap
Run workflow, paste the refund's 12-character code, run it, and approve the
second job. The run is public and prints no ad, seller or amount; if nothing
was sent, a mail says why. It needs two operator actors, `ad-refund-check` and
`ad-refund-send` (`docs/operator-actors.md`): the secret
`OPERATOR_TOKEN_AD_REFUND_CHECK` in the repository, and
`OPERATOR_TOKEN_AD_REFUND_SEND` in the `refund-approval` environment alone,
which must require a reviewer and allow the `main` branch only. Until both
exist the workflow stops, and `refundClick` on
`GET /__operator/seller-ads.json` says what the server is missing.

## Answer-quality checks

Three checks grade what the paid model tools answer. Each spends real money on real upstreams, so
none runs in CI and none runs by itself unless switched on.

- `report-quality` (`spend.yml`) grades one rotating group of the paid reports each ISO week; four
  weeks cover all ten. It runs on dispatch (`gh workflow run spend.yml --ref main -f
  job=report-quality`), and weekly on Mondays once the repository variable `REPORT_QUALITY_WEEKLY`
  is set to `on`. Unset, the schedule starts nothing. Every run waits for the `spending`
  environment's approval: a scheduled run nobody approves grades nothing (earlier scheduled listing
  passes ended canceled that way). One run is held to `REPORT_QUALITY_MAX_USD` (repository
  variable, default 3.00) by the list prices of the reports it asks for; the four groups' list prices sum to 2.55, 2.80, 1.20
  and 2.85, so about 9.40 for a full four-week cycle at most. A thin report opens "Scheduled check
  needs review: report-quality".
- `decide-golden` (`spend.yml`) plans the golden set of `/api/decide` on a local boot and checks that
  each plan can run (`scripts/decide-golden-eval.mjs`); no plan is executed and no seller is paid; the model
  calls are billed to the audit keys. It runs on dispatch (`gh workflow run spend.yml --ref main -f job=decide-golden`), and weekly on Thursdays
  once the repository variable `DECIDE_GOLDEN_WEEKLY` is set to `on`. Unset, the schedule starts
  nothing. Every run waits for the `spending` environment's approval. It needs two secrets of its
  own, `OPENROUTER_AUDIT_KEY` and `OPENAI_AUDIT_KEY`, and stops without them. One run is held to
  `DECIDE_GOLDEN_MAX_USD` (default 3.00) by the cost the decision service meters, and fails under
  `DECIDE_GOLDEN_MIN_PASS` percent of tasks passed (default 85) or when the cap stops it. A failed
  run opens "Scheduled check needs review: decide-golden".
- `scripts/known-answer-run.mjs` checks model-backed tools against answers fixed in advance, on a
  local boot with an audit key, under `KNOWN_ANSWER_MAX_USD` (default 3). It keeps its last results
  in a private directory to tell a drop from a first failure, so it is run by hand: once a month,
  and after any change to a model, a prompt or the cost table.

## Drain and restarts

- A deploy overlaps the old and new containers, so there is no gap. On SIGTERM the server stops
  taking new work, lets ordinary requests finish, and aborts report composites still running
  (their 503 is never settled, so nobody is charged).
- A scheduled turn that throws is contained and counted by name (`containedTurns`); a name that
  keeps throwing pages.
- The `[drain]` marker (or a `drain` dispatch) moves the CI burner's balance back to the revenue
  wallet through paid tool calls; it never touches a buyer's funds.

## Backups and restore

- `src/backup.js` writes an encrypted offsite backup nightly. The `backup` status word reads
  `unencrypted` without the encryption key, `unconfigured` without the bucket settings in
  production, and `not-expiring` while a night past the retention period is still stored (the
  storage's lifecycle rule on `backups/` is missing, on the backup bucket or the vault), and each
  pages. The retention period is kept by those lifecycle rules, never by a delete from the server.
- The public `backup` word also reads `unproven` in production when no vault is configured
  (`BACKUP_VAULT_S3_*` unset on the server) or when the vault's copy or restore drill is not
  current. The operator view (`GET /api/gateway-status` with the `operator-read` actor's token, under `backup`, and
  `GET /__operator/backup.json`) shows whether the vault is configured (`vault.configured`), when
  the last backup succeeded and its size (`lastSuccess`, `lastRunBytes`, `storedBytes`), and the last
  restore drill's date, night and result (`vault.lastDrill`, `vault.lastDrillPassAt`).
- Restore with the app stopped: download the objects, then
  `node scripts/backup-restore.js --state-dir <day>/state` (the state database: schema first, then
  each table); a build that still keeps files on a volume also restores those with
  `node scripts/backup-restore.js <object-file> --unbundle <dir>`. Start the app and read
  `/health`.
- A restore brings back every row erased since that backup or snapshot was made. Before the app
  takes traffic again, run every erasure and deletion request handled since the restored night
  once more (`scripts/erase-subject.js`, from the owner's record of requests).
- The hosting provider also snapshots a disk on whatever schedule the disk carries, and `/privacy`
  states what it may be: daily only on the database disk (each snapshot deleted within a week),
  none on the Redis disk. `disk-snapshots.yml` reads the schedules and every snapshot's expiry
  daily and opens "Scheduled check needs review: disk-snapshots" when a schedule differs, a
  daily snapshot of the database disk is kept more than 7 days, a snapshot on that disk is not
  one of the daily ones (a manual, weekly or pre-patch one), any snapshot is kept longer than the
  backup retention period (`BACKUP_KEEP_DAYS`, 14) or has no expiry, or the read fails. It needs the repository variables `RAILWAY_PROJECT_ID`,
  `SNAPSHOT_DATABASE_VOLUME` and `SNAPSHOT_STORE_VOLUME` (each disk's name as the provider lists
  it); unset, it pages.
- After any database patch or upgrade, delete the provider's pre-patch disk backup once the patch
  is confirmed good. It is a snapshot the page does not name (the page says daily ones only), so
  the daily check pages while it exists, and it still holds any row erased after it was made.
- When creating any new store on the hosting provider, set its snapshot schedule before it holds
  data: off for Redis, daily only for the database. A new database service starts with daily,
  weekly and monthly snapshots on.

### Restore drill (monthly)

The vault job (`scripts/backup-vault.js`, its own scheduled service) runs the drill by itself when
no drill has passed in `BACKUP_DRILL_EVERY_DAYS` (30) days, or when the last one failed. A drill reads
the newest night in the vault, holds every object to its recorded size and digest, decrypts it,
restores the state tables into a throwaway database it starts in a temporary directory and removes
after, and holds each table to the row count the backup recorded. It never touches the production
database. The dated record is `status/latest.json` in the vault (`drill.at`, `drill.day`,
`drill.result`, `lastDrillPassAt`), which the server reads hourly.

Once a month:

1. Read `vault.lastDrill` and `vault.lastDrillPassAt` in the operator view. A pass within 35 days
   (`BACKUP_DRILL_STALE_DAYS`) and a public `backup` word of `ok` is the proof; write the date below.
2. To run one by hand, start the vault service's job with the drill forced and the copy skipped:
   `node scripts/backup-vault.js --drill --no-copy` (in that service, with its own variables; it
   needs `initdb` and `pg_ctl`, which its image carries). It exits 0 on a pass.
3. A failed drill names the tables that did not match in the job's log and turns the word to
   `unproven`. The next run drills again unasked. Find the cause before closing the page.

Last drill read by the owner: (date, night restored, result)

## Emergency levers

- `SIGNING_HALTED=1` on the server stops everything this deployment signs or pays: purchases from
  outside sellers on every chain, attestations, subscription activations and renewals, session
  channels, the sponsored Tempo fee, our own relayers (Robinhood Chain, Ink, and the Stellar
  facilitator), referral settlement, bitcoin Lightning refunds, and the claim every refund run makes before
  it sends. The list is `scripts/lib/signing-paths.js`. The code reads it at call time, but a host
  variable reaches the process only with a restart, so on the host it takes a redeploy. A paid call
  that would sign answers 503, never settled on x402, MPP evm, card or credits; a rail only our own
  relayer settles refuses the payment before the run. Sales that an outside facilitator settles,
  new Lightning invoices and card refunds go on. Set `off` to lift it. The Lightning wallet service
  and the Stellar facilitator read the same variable from their own environments: set it there too
  when their own key or host is in doubt.
- `LOAD_SHED=off`, `MONITOR_SCHEDULER=off`, `X402_INDEX_CRAWL=off`, `MPP_INDEX_CRAWL=off`: each
  turns off one subsystem; see [configuration.md](configuration.md) for every switch.
- Never block, cap or pause a paying buyer to protect spend: protect spend with the per-chain and
  per-payer guards the code already enforces.

## Self-hosting backups

The steps above describe the hosted service. An operator of a self-hosted server follows the
wiki instead: [Self-Hosting, "Backing up a self-hosted server"](../wiki/Self-Hosting.md#backing-up-a-self-hosted-server)
covers what the data directory holds, a safe copy of the SQLite files while the server runs, the
optional nightly offsite backup and its settings, restore, and a restore test.
