---
name: batch
description: Run an Agent402 batch end to end - one worktree per independent piece, briefed agents, one merge onto the dev branch, the reviewer gate (money-security, copy-rules, perf-ops, batch-reviewer, snare), the full suite mirroring every CI lane, a draft PR merged only by merge-on-green, production verification, and a findings log. Use when the user says /batch, "start a batch", "batch these", or asks to fan work out across agents and ship it as one PR.
argument-hint: "<batch name> <work items>"
---

# Batch: $ARGUMENTS

The batch named above is built with the steps below. Each step ends in an observable result;
do not start the next step until the result is in hand. `CLAUDE.md` ("Dev / CI / deploy
workflow", "Splitting work across agents", "Testing") and the matching `.claude/rules/*.md`
files are the rules; this skill is the order.

## 1. Worktrees, one per independent piece
Pieces are independent only when neither reads the other's output and they write no common
file, store or wallet. For each piece, under the session scratchpad:

```sh
git worktree add -b <batch-branch>-<piece> <scratchpad>/<piece> <dev head>
```

`node_modules`: for read-only runs, link the main checkout's `node_modules` into the worktree.
An agent that must install first removes the link (`rm node_modules`, the link only), then runs
`npm ci --ignore-scripts && npm rebuild better-sqlite3`. Never run `npm ci` through the link: it
empties the main checkout's `node_modules`.

Result: `git worktree list` shows one worktree per piece, each on its own branch from the dev head.

## 2. Brief each agent
One brief per piece, built from this template. The brief is the agent's whole context.

- **Goal**: one sentence, the observable outcome.
- **Facts already verified**: what you checked and how (file:line, a command and its output),
  and what is ruled out, so the agent does not re-derive or contradict it.
- **Read first**: `CLAUDE.md`, the matching `.claude/rules/*.md`, the named source files.
- **Build**: the change, scoped narrowly; what not to touch.
- **Tests that must fail without the fix**: name the scenario; the agent proves the test fails
  on the unfixed code.
- **Mutation checks on copies, never `git stash`**: revert each fix in a scratch copy and
  confirm a test fails; never stash, reset or check out over working files.
- **Suites to run, with exit codes**: list them; every exit code goes in the report.
- **Report shape and length**: what changed (files, one line each), tests added, every run
  with its exit code, commit SHA; a line budget (for example under 30 lines).
- **Commit rules**: subject starts `[test] `, under 72 characters (checked by
  `scripts/test-commit-message-framing.js`), mechanism only, no em dashes, US spelling; the
  session's attribution trailers; stage explicit paths, never `git add -A`; no `CHANGELOG.md`
  or `src/changelog.js` edits by piece agents (the merge step writes them); no push.

Result: every piece has a running agent with a brief that names its tests and report shape.

## 3. Environment facts for every agent
Put these in every brief that runs code:
- Node 24 on `PATH` (the repo's engines; older Node fails suites in ways that look real).
- A local Postgres URL needs `?sslmode=disable`.
- Redis: a local `redis-server` on a port below 32768, one per suite run that needs it.
- Suites that need the private cost table read `UPSTREAM_COSTS_FILE`; the table is never
  printed, logged or quoted.
- A child process's JSON result is read with `scripts/lib/child-json.js` (`childJson`), never
  from the last line of stdout.
- A suite that seeds more tools per seller than the cap imports `scripts/lib/uncapped-sellers.js`
  before any `src/` module.
- An offline suite imports `scripts/lib/offline-stores.js` first.
- A booted server spreads `ownStoreEnv(label)` after `process.env` and listens on port 0.

Result: no agent report names an environment failure that one of these facts would have prevented.

## 4. Merge in one place
On the dev branch (or a fresh batch branch from main when the dev branch carries a bad commit;
`merge-on-green.sh` merges such a PR only once its head is pushed to the dev branch, where push CI runs),
merge every piece branch, one at a time:
- Resolve each conflict by reading both sides; never take one side whole.
- Regenerate generated files instead of merging them (page dates, published slugs, pack
  prices, counts).
- `node --check src/server.js && node --check src/x402-index.js`.
- Write the `CHANGELOG.md` and `src/changelog.js` entries for the batch, then
  `node scripts/gen-page-dates.js --write`.

Then, on the branch's final commit (after the changelog), run the guards a merge most often
breaks: `scripts/test-commit-message-framing.js` (subjects, trailers), `scripts/test-ci-coverage.js`
(every new suite in a lane) and `scripts/test-config-reference.js` (a later commit that reads a
setting makes the generated reference stale).

Result: one branch holds every piece; `git log --oneline main..HEAD` lists each piece's commits;
both `node --check` runs exit 0; `scripts/test-page-dates.js` and the three guards above exit 0.

## 5. The gate
On the merged diff (`git diff main...HEAD`), in parallel, each in its own fresh context:
- `money-security-reviewer` (money paths, security, 8/10-confidence findings),
- `copy-rules-reviewer` (claims against code, repo rules),
- `perf-ops-reviewer` (hot paths against main, alarms, rollback),
- `batch-reviewer` (merge integrity, whole-diff correctness),
- `snare-reviewer` (proven exploits only, walked class by class over every changed file; its
  summary block names the head it read, and any finding in it is fixed before the PR is merged).
  Run it again on the final head; step 6 posts its counts.

Alongside them:
- The full suite mirroring every `deploy.yml` lane, job by job and shard by shard:
  `bash scripts/ci/run-test-job.sh --all-lanes --keep-going` reads every job publish-gate waits
  on through `expandedDeployWorkflow()` (the lane files and the steps of each job's own: kit
  suites, booted-server checks), runs each matrix shard in turn with its CI env (secrets blank,
  as a fork PR; `--with-secrets` with `UPSTREAM_COSTS_JSON` exported runs as a push does), boots
  the job's free-mode server on a free port, and gives a job that lists Redis or Postgres fresh
  ones of its own (redis-server with appendonly on, initdb + pg_ctl; both on PATH). It ends with
  a per-lane table and exits nonzero on any failed step. `--job <name>` (with `--shard N`) runs
  one lane; `--list` shows each plan and what it skips and why (GitHub actions, installs through
  the shared node_modules, the runner image's apt packages). Run it in a fresh clone with its
  own `npm ci`.
- Mutation re-checks of every fix in the batch, on copies.
- Docker image build and smoke: `docker build` then boot the image as
  `.github/workflows/docker-build-check.yml` does and wait for `/health` 200.
- A local secret scan of the batch's commits with the CI job's config
  (`.github/workflows/secret-scan.yml`):
  `gitleaks git --config .gitleaks.toml --redact --log-opts="-m origin/main..HEAD" --verbose`
  exits 0, then `gitleaks dir --config .gitleaks.toml --redact .` for the working tree.

Fix every finding with a test that fails without the fix, then re-run the reviewer and suites
the fix touches. A change made after the full suite ran, however small, means the full suite
runs again on the final head before the PR is marked ready. Result: every reviewer verdict is SHIP, every suite and the image smoke exit 0,
and every mutation makes a test fail.

## 6. Push and merge
Push only on the owner's word. Open a draft PR from the batch branch. Watch the push-event run
(`gh run list --event push`), never the PR-event run, which skips tests and ends green. Before
marking the PR ready, read its code-scanning alerts
(`gh api "repos/{owner}/{repo}/code-scanning/alerts?ref=refs/pull/<pr>/merge&state=open"`) and fix
every alert the batch introduced, test scripts included, with the same test-first rule as step 5.
Run Snare on the final head, then post only the counts part of its summary block as a PR
comment (the `SNARE-SUMMARY-BEGIN` line, the `Head:` line, the `Snare:` counts line and
the `SNARE-SUMMARY-END` line; never the findings list, so no unfixed finding is published).
Merge only with `scripts/merge-on-green.sh <pr>`: it refuses unless the newest block for the
exact SHA it merges, posted by the owner, a member or a collaborator, parses exactly and reads 0
for every count and "To fix before merging: 0" (`scripts/lib/snare-verdict.js`);
`--no-snare` is the owner's explicit override.
With `--outside-review` (on request only), it also refuses while the outside reviewer's pinned
summary of that SHA lists any item under "To fix before merging", of any severity
(`scripts/lib/outside-review-summary.js`), so fix each one first.

Result: the PR has no open code-scanning alert from the batch, carries a clean Snare counts
block for its head, and is merged by the helper, pinned to the tested SHA, every required check
green.

## 7. Production verification
- `GET /health`: `meta.build` equals the merge commit.
- `GET /api/gateway-status`: read every word; any word that is not its healthy value is
  explained or fixed.
- The deploy job's "Bazaar listing validation on the new build" step is green.
- For a `[publish]` commit: `npm view <pkg> version` equals the package's `package.json`.
- For a deploy that adds routes: dispatch `bazaar-presence.yml` on `main` (one process, no matrix;
  it buys each newly missing route once, under its cap) and read `0 still missing`. The deploy's
  own register job runs only on its marker, so a new route is otherwise unlisted until the next
  scheduled check.
- The phone path, no phone needed: `TARGET_URL=https://agent402.tools node scripts/phone-path-check.js`
  (Chromium at 375 px with touch): it opens /start, taps Copy on the Claude desktop step and reads
  the hosted connector address from the clipboard, calls `hash` (the sample prompt's tool) through
  that address over /mcp, then opens /recipes and taps a prompt's Copy. One free call, nothing paid.
- Before a release that changes setup or payment copy, the owner runs the path once on a real
  phone: find the site, add the connector in the Claude app, make a first free call; once credits
  are on sale, a first paid call as well.

Result: each read recorded with its value, the phone-path check exits 0 with every step `ok`,
and for a release that changes setup or payment copy, the owner's phone run recorded (what was
tapped, the first free answer, and the first paid answer once credits are on).

## 8. Findings log
After each gate, append the gate's findings to the per-batch findings log kept in the private
memory folder, outside the repository, using the columns in `findings.md` beside this file. Name
the class of each finding, not only the instance. When a class appears a second time, add a
guard test or a step to this skill in the same batch, and record which in the log.

Result: the log has one row per finding with its fixing commit and, for a repeated class, the
guard or skill step added.

## Common misses
- A local full suite that runs only the lane files: every job runs suites in steps of its own; run `bash scripts/ci/run-test-job.sh --all-lanes --keep-going`, and commit framing (`COMMIT_RANGE=origin/main..HEAD node scripts/test-commit-message-framing.js`).
- A dependency or version bump without regenerating what it feeds: THIRD_PARTY_NOTICES.txt, the plugin manifests' version, docs/configuration.md.
- A piece that pins hashes or snapshots of shared chrome (nav, footer) before another piece changes that chrome: re-pin after the merge.
- Commit trailers or footers naming an AI (the framing check refuses them).
- A commit subject over 72 characters.
- A child's JSON read from its last line instead of `childJson`.
- A test seeding past the per-seller cap without importing `uncapped-sellers.js`.
- A Postgres URL without `sslmode=disable`.
- `npm ci` run through a `node_modules` link.
- A timing check that sleeps a fixed time and then counts, or a loop that counts pauses: wait
  for the outcome with `waitUntil` (`scripts/lib/wait-until.js`, a deadline of wall time), then
  confirm nothing more follows (a loaded host stretches every pause; `test-wait-deadlines.js`).
- An import added to a module that loads stores at import time: it moves their boot ahead
  of the state database's first read; keep shared constants in a module of their own.
- A CodeQL-shaped substring check on URLs in a test (compare by equality).
- Values interpolated into a generated script's source (pass them as argv).
- A workflow edited on one branch and deleted on another.
- A new per-client limit keyed on the raw `req.ip`: key it on the shared limiter key (an IPv6
  client counts as its /64), or rotation inside one block beats it.
- An outbound side effect (mail, webhook, chain read) triggered before the payment or proof of
  work is verified: send only for a run that passed its gate.
- A switched feature (off by default) whose changelog, wiki or page line is not tied to its
  switch: add its row to `scripts/test-changelog-switched.js` and scope the wiki text to the
  setting.
- A token or non-dollar amount turned into dollars by its decimals: book the USD price recorded
  with the sale; grep every such site when one is found.
- An `apt-get install` in a workflow: CI installs apt packages only through
  `bash scripts/ci-apt-install.sh <package>...` (bounded attempts, mirror failover).
- A brief that changes something a guard or a comment already decides: grep `scripts/` and
  the module for it first, and treat what they record as a constraint.
- A catalog `description` (the 402 listing text) shortened: page-only text goes in
  `pageSummary` (`scripts/test-bazaar-listing-parity.js`).
- A new refusal or miss rule that is not a narrow named list with controls proving every
  other request is answered as before.
