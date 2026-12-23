---
name: batch
description: Run an Agent402 batch end to end - one worktree per independent piece, briefed agents, one merge onto the dev branch, the one pre-merge gate (money-security, copy-rules, perf-ops, batch-reviewer, snare and /devil, with the push-event CI run as the full suite), a draft PR merged only by merge-on-green, production verification, and a findings log. Use when the user says /batch, "start a batch", "batch these", or asks to fan work out across agents and ship it as one PR.
argument-hint: "<batch name> <work items>"
---

# Batch: $ARGUMENTS

The batch named above is built with the steps below. Each step ends in an observable result;
do not start the next step until the result is in hand. `CLAUDE.md` ("Dev / CI / deploy
workflow", "Splitting work across agents", "Testing") and the matching `.claude/rules/*.md`
files are the rules; this skill is the order, and its steps 5 and 6 are the one definition of
the pre-merge gate (the reviewer agents and the /devil skill point here).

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
  confirm a test fails; never stash, reset or check out over working files. The piece author
  owns this check for each fix; the gate re-runs it once on the merged tree (step 5).
- **Suites to run, with exit codes**: list them; every exit code goes in the report.
- **Report shape and length**: what changed (files, one line each), tests added, every run
  with its exit code, commit SHA; a line budget (for example under 30 lines).
- **Commit rules**: subject starts `[test] `, under 72 characters (checked by
  `scripts/test-commit-message-framing.js`), mechanism only, no em dashes, US spelling; no AI
  attribution trailer or footer (the same check refuses them); stage explicit paths, never
  `git add -A`; no `CHANGELOG.md`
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

Then, on the branch's final commit (after the changelog), run
`COMMIT_RANGE=origin/main..HEAD node scripts/test-commit-message-framing.js` (subjects,
trailers): a pushed subject cannot be reworded without force-pushing the dev branch, so this
one repo-rule check runs before the push; CI runs the rest.

Result: one branch holds every piece; `git log --oneline main..HEAD` lists each piece's commits;
both `node --check` runs and the framing check exit 0.

## 5. The gate
Steps 5 and 6 are the one definition of the pre-merge gate. Each check has one owner, so no
check runs twice for the same result:

- **Full suite**: the push-event CI run (every `deploy.yml` lane in parallel). Run locally only
  what CI does not run on a push: one lane to reproduce a CI failure
  (`bash scripts/ci/run-test-job.sh --job <lane>`, `--shard N` for a matrix job; `--list` shows
  each plan), the Docker image smoke (`docker build`, then boot the image as
  `.github/workflows/docker-build-check.yml` does and wait for `/health` 200; that workflow is
  dispatch-only), and the secret scan (below; CI scans only after the push).
- **Repo-rule suites** (copy absolutes, third-party names, spelling, hidden characters, CI
  gating and coverage, config reference, page dates): CI. A reviewer runs one locally only to
  reproduce a failure or to settle a claim. Commit framing is the exception, in step 4.
- **Mutation checks**: the piece author, on copies, for each fix (step 2), and one re-check of
  every fix on the merged tree by the session running the gate (a merge can silently undo a
  fix). Reviewers mutate only a fix they suspect no test covers.
- **Merge integrity**: `batch-reviewer`.
- **Money and security**: `money-security-reviewer` (with the high-confidence security review);
  `snare-reviewer` for proven exploits, class by class over every changed file.
- **Copy and claims**: `copy-rules-reviewer`. **Cost and operations**: `perf-ops-reviewer`.
- **Legal, truth and outside parties**: /devil (the operator's skill). A local pre-push hook
  refuses a push to the dev branch unless a /devil report from the last 48 hours has a line
  `head: <full sha>` naming the pushed commit or an ancestor.

The order:
1. With the owner's go, push the merged head to the dev branch at once, so the CI run and the
   reviewers work in parallel (when no /devil report names the head or an ancestor yet, run
   /devil on the merged head first).
2. In parallel, each in its own fresh context, on the merged diff (`git diff main...HEAD`):
   the four reviewers, `snare-reviewer` and /devil. Alongside them, the Docker image smoke and
   the local secret scan with the CI job's config (`.github/workflows/secret-scan.yml`):
   `gitleaks git --config .gitleaks.toml --redact --log-opts="-m origin/main..HEAD" --verbose`
   exits 0, then `gitleaks dir --config .gitleaks.toml --redact .` for the working tree.
3. Collect every finding (reviewers, Snare, /devil, red CI lanes, and the code-scanning alerts
   the batch introduced, test scripts included:
   `gh api "repos/{owner}/{repo}/code-scanning/alerts?ref=refs/pull/<pr>/merge&state=open"`
   once the draft PR exists) and fix them in ONE round, each with a test that fails without
   the fix. A red lane is reproduced with its one lane locally and traced to its cause, never
   labeled flaky. Then re-check the mutation of every fix in the batch once on the merged tree
   and report each as CAUGHT or MISSED; close every MISSED with a test.
4. Final pass on the final head: `snare-reviewer` and /devil again; each of the four reviewers
   reads the changes since the head it last reviewed, in its own area, and gives its verdict on the
   final head (the merge needs all six on that exact SHA, step 6). Push the final head; its push-event run is the full suite.

Result: every reviewer verdict is SHIP; Snare reads 0 for the final head; a /devil report
names the final head with no blocker; the push-event run on the final head is green; the image
smoke and both secret scans exit 0; every mutation re-check is CAUGHT.

## 6. Push and merge
Push only on the owner's word. Open a draft PR from the batch branch. Watch the push-event run
(`gh run list --event push`), never the PR-event run, which skips tests and ends green. Before
marking the PR ready, no code-scanning alert from the batch is open (step 5.3).
Post only the counts part of Snare's final-head summary block as a PR comment (the
`SNARE-SUMMARY-BEGIN` line, the `Head:` line, the `Snare:` counts line and the
`SNARE-SUMMARY-END` line; never the findings list, so no unfixed finding is published).
Merge only with `scripts/merge-on-green.sh <pr>`: it refuses unless the newest block for the
exact SHA it merges, posted by the owner, a member or a collaborator, parses exactly and reads 0
for every count and "To fix before merging: 0" (`scripts/lib/snare-verdict.js`);
`--no-snare` is the owner's explicit override.
Post the other five verdicts the same way, as a second block in its own PR comment, only after each
review has reported SHIP on that exact SHA with nothing left to fix. Both readers fail closed: a
later comment from the owner, a member or a collaborator that quotes a block or names its marker, and
a blank line inside a block, read as a block that does not pass, and the way on is to post the block
again in a new comment. Never write a line for a review that did not run:

```
REVIEWS-SUMMARY-BEGIN
Head: <full sha>
Devil: SHIP | To fix before merging: 0
Money and security: SHIP | To fix before merging: 0
Copy rules: SHIP | To fix before merging: 0
Performance and operations: SHIP | To fix before merging: 0
Merge integrity: SHIP | To fix before merging: 0
REVIEWS-SUMMARY-END
```

The helper refuses when the newest block for that SHA lacks a review, lists one twice, or holds any
other verdict or count (`scripts/lib/required-reviews.js`), and names the review. No flag skips a
block that is posted. The owner's override for a PR this gate does not cover (a dependency update, a
docs-only change, an urgent fix) is off by default: `--no-reviews` is refused unless the owner has also
set `MERGE_NO_REVIEWS_PR` to that PR's number for the run, and never with `--no-snare`. It sets aside
only a PR that carries no reviews block: a block that is there is read, and one that does not pass or
names another head refuses the merge. The helper cannot tell a batch PR from any other, so this part
is the operator's rule: never pass `--no-reviews` on a batch PR and never set the variable yourself;
setting it is the owner's own step.
A new head needs its own two blocks, and no review starts over for them: Snare and /devil read the
final head (step 5.4), and each of the four reviewers reads only the changes since the head it last
read, in its own area.
The outside review is not one of the six and has no line in the reviews block. It runs only on
request, at most once for a release (one that changes money, sign-in, the router or how outside
input is read), on the final head after Snare reads 0: `--outside-review` then refuses while the
outside reviewer's pinned summary of that SHA lists any item under "To fix before merging", of any
severity (`scripts/lib/outside-review-summary.js`). It is never asked for a second time. Fix every
item it lists, each with a test; `snare-reviewer` re-checks the fixes on the new head and gains a
check for each class it had missed; then that head merges with its own two blocks and without
`--outside-review`.

Result: the PR has no open code-scanning alert from the batch, carries a clean Snare counts
block and a complete reviews block for its head, and is merged by the helper, pinned to the tested SHA, every required check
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
- A payment field read with a different decoder than the rail verifier uses (base64 low-byte reader versus Node's decoder, number parsing, address case): our screen or cap reads one transaction while the rail settles another. Refuse non-canonical text at intake on every rail (Snare class 21).
- A serial local full suite run before the push: the push-event CI run is the full suite; locally, run commit framing (`COMMIT_RANGE=origin/main..HEAD node scripts/test-commit-message-framing.js`) and one lane to reproduce a CI failure.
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
- A new gate line, refusal branch or clause that no test fails without: the author and each
  reviewer delete or invert every new gate line in a copy (`copyModuleTree`, never a stash) and
  name the suite that went red; a line no suite catches gets its case before the gate closes.
- A guard whose read set is narrower than what the feature arms (tool lists read where packs,
  aliases or connector names are armed too): build the guard's list from the same source the
  feature reads, never a second hand-kept list.
- A new kept field, header part, log line or store without its /privacy line: for every value
  the change writes to a store or log, name the /privacy sentence that covers it, or add one.
- A screen or matcher tuned on invented text: judge it on real seller listings and real buyer
  queries, with honest controls that must still be served, before it ships.
- A public sentence broader than the code (every, never, any, all, each): read the code path
  for every case the sentence covers, and scope the sentence to what the code does.
- A money promise (a refund, a claim window, a hold, a payout) on any surface without the matching
  /terms clause, its alarm and its expiry: add all three in the same change.
- A rename or switch change that updates the code and misses the copy: grep the old word across
  src/, wiki/, docs/, the package READMEs, llms.txt and the changelog before closing the piece.
- An unpaid surface beyond the free tools (a lookup, a board, a warm start) whose CPU grows with
  input or stored rows: time its first and repeat reads at the largest stored size; the free-tier
  ReDoS suite reads tools only.
- A screen decided by a closed word list (aimed phrasing, seller names, directives): the next
  spelling beats it; serve seller text as values we build (allowlists, decoded fields, an
  envelope), as `scripts/test-seller-text-structural.js` does.
- A capped map, slot set or pool with no eviction, or freed only on a long timer: say how a full
  cap recovers and test that a new key gets a slot once the cap is full; a refuse-when-full
  site is listed with its recovery in `scripts/test-capped-maps.js`.
- A shared unpaid pool or queue one caller can fill (several cheap keys, rotation inside a
  block): bound each caller's share of it and test one caller holding many keys.
- An identity, ownership or "self" read from a seller-written field (payTo, url, homepage, a
  registry host): identity comes from a proof we check (a signature, a served secret), never
  from text the seller wrote.
- A name for something of ours (a reviewer, a flag, a package, a module) that is another party's
  mark: search the name before it is used; a mark found later is renamed and added to
  `OUTSIDE_MARK_HASHES` (`scripts/test-no-third-party-names.js`).
- A price, count or label typed in a script, test or page beside the catalog value it copies
  (canary legs, floors, pack prices): read it from the catalog source, or hold it there with a
  test such as `scripts/test-canary-leg-prices.js`.
