#!/usr/bin/env bash
# Merge a PR from the dev branch only after the PUSH-event run of its head SHA
# has every test lane green, then report what main deployed.
#
# Why this exists: with a PR open, every push spawns TWO deploy.yml runs (push
# and pull_request). "The first run matching the SHA" is usually the PR run,
# which finishes earlier and never deploys. Merging on it (2026-08-25) meant
# the tree-gate on main - which only trusts push-event runs - had no green run
# to match and re-ran the whole suite; on 2026-08-22 the same mistake cancelled
# a deploy outright. The push run is the only one that counts, so this script
# refuses to consider any other.
#
# Three things the 2026-08-25 review added, each a way "green" could have been
# hollow: the merge is pinned to the SHA that was tested (a push between the
# check and the merge would otherwise land untested, and --admin bypasses branch
# protection); "green" means every test* LANE concluded success, not the run -
# a marker-less commit skips every lane and the run still concludes success;
# and every SHA is shape-checked before it is used, so an API hiccup cannot
# turn into a merge of "null".
#
#   scripts/merge-on-green.sh <pr-number> [branch] [--no-snare] [--outside-review] [--no-reviews]
#
# After CI is green it requires a clean Snare block posted for the head SHA
# (see "Snare" below; --no-snare is the owner's explicit override) and the
# other five reviews recorded for it (see "Required reviews" below; no flag
# skips them on its own: --no-reviews is refused unless the owner also names
# this PR in MERGE_NO_REVIEWS_PR for the run, never beside --no-snare, and it
# sets aside only a PR that carries no reviews block: one that is there is
# read, and one that does not pass or names another head refuses), and
# it refuses while any review of the head SHA, by anyone, requests changes (see
# "Reviews" below; no flag skips it). It waits for an outside review only on
# request: --outside-review (see "Outside review" below).
#
# Needs gh (authenticated) and jq. Exits non-zero, merging nothing, on any doubt.
set -euo pipefail
usage() { echo "usage: scripts/merge-on-green.sh <pr-number> [branch] [--no-snare] [--outside-review] [--no-reviews]"; }
# WHERE IT RUNS (2026-12-08). The helpers it calls (lib/snare-verdict.js,
# lib/outside-review-summary.js, sync-dev-branch.sh, the commit subject check)
# are read from the checkout this script sits in, and that checkout must be the
# tree being merged. Run as `bash <(git show main:scripts/merge-on-green.sh)`,
# $0 is /dev/fd/N: there is no scripts/lib beside it, and the helper lookup
# broke mid-merge. So the directory is resolved first and the run stops,
# merging nothing, when the helpers are not beside the script; everything after
# runs from that checkout's root.
SCRIPT_SRC="${BASH_SOURCE[0]:-$0}"
SCRIPT_DIR=$(cd "$(dirname -- "$SCRIPT_SRC")" 2>/dev/null && pwd -P) || SCRIPT_DIR=""
if [ -z "$SCRIPT_DIR" ] || [ ! -f "$SCRIPT_DIR/merge-on-green.sh" ] || [ ! -f "$SCRIPT_DIR/lib/snare-verdict.js" ] || [ ! -f "$SCRIPT_DIR/lib/required-reviews.js" ]; then
  echo "merge-on-green: cannot find scripts/lib beside this script (run as '$SCRIPT_SRC'), so its helpers would be missing or another tree's - not merging."
  echo "Run it from a checkout of the PR's head: git checkout --detach <head sha> && bash scripts/merge-on-green.sh <pr>"
  exit 2
fi
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd -P)
cd "$REPO_ROOT"
# The branch deploy.yml runs push CI on (besides main). A PR is gated on the
# push-event run of its head SHA there; see PUSH RUN below.
PUSH_CI_BRANCH="claude/sweet-brown-i99jl3"
# An unknown flag is refused, never read as a branch name: a mistyped or retired
# override must not merge against a branch nobody meant.
NO_SNARE=0; OUTSIDE_REVIEW=0; NO_REVIEWS=0; ARGS=()
for a in "$@"; do
  case "$a" in
    --no-snare) NO_SNARE=1 ;;
    --outside-review) OUTSIDE_REVIEW=1 ;;
    --no-reviews) NO_REVIEWS=1 ;;
    -*) echo "unknown option '$a' - not merging"; usage; exit 2 ;;
    *) ARGS+=("$a") ;;
  esac
done
[ "${#ARGS[@]}" -le 2 ] || { echo "too many arguments (${ARGS[*]}) - not merging"; usage; exit 2; }
set -- ${ARGS[@]+"${ARGS[@]}"}
[ -n "${1:-}" ] || { usage; exit 2; }
PR="$1"
BRANCH="${2:-claude/sweet-brown-i99jl3}"
# --no-reviews (see REQUIRED REVIEWS below) is OFF by default: the flag alone
# is refused. It is read only when the owner has also named this PR's number in
# MERGE_NO_REVIEWS_PR for this run, so a value left in a shell never opens a
# second PR, and never together with --no-snare: a merge without the reviews
# block still needs Snare's clean block for the SHA. Refused here, before any
# read or wait. Nothing here can tell who set the variable, so the refusal
# names it and prints no ready command: setting it is the owner's own step.
if [ "$NO_REVIEWS" = "1" ]; then
  if [ "$NO_SNARE" = "1" ]; then
    echo "REQUIRED REVIEWS: --no-reviews cannot be used with --no-snare: a merge without the reviews block needs Snare's clean block for the SHA - not merging"
    exit 1
  fi
  if [ "${MERGE_NO_REVIEWS_PR:-}" != "$PR" ]; then
    echo "REQUIRED REVIEWS: --no-reviews is off. It is the owner's override for a PR the batch gate does not cover (a dependency update, a docs-only change, an urgent fix),"
    echo "and it is read only when the owner has set MERGE_NO_REVIEWS_PR to this PR's number for this run. Setting it is the owner's step and nobody else's;"
    echo "it never sets aside a reviews block that is posted on the PR - not merging"
    exit 1
  fi
fi
WORKFLOW="${GATE_WORKFLOW:-Deploy to Railway}"
is_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
# --outside-review reads the reviewer's names from configuration (see OUTSIDE
# REVIEW below); a request with them unset is refused here, before any wait.
OR_BOT="${OUTSIDE_REVIEW_BOT:-}"
OR_SUMMARY_MARKER="${OUTSIDE_REVIEW_SUMMARY_MARKER:-}"
OR_BILLING_MARKER="${OUTSIDE_REVIEW_BILLING_MARKER:-}"
OR_WAIT_SECONDS="${OUTSIDE_REVIEW_WAIT_SECONDS:-1800}"
OR_POLL_SECONDS="${OUTSIDE_REVIEW_POLL_SECONDS:-60}"
if [ "$OUTSIDE_REVIEW" = "1" ]; then
  if [ -z "$OR_BOT" ] || [ -z "$OR_SUMMARY_MARKER" ]; then
    echo "OUTSIDE REVIEW: --outside-review needs OUTSIDE_REVIEW_BOT (the reviewer's login) and OUTSIDE_REVIEW_SUMMARY_MARKER (its summary comment's marker) set - not merging"
    exit 1
  fi
  [[ "$OR_WAIT_SECONDS" =~ ^[0-9]+$ && "$OR_POLL_SECONDS" =~ ^[1-9][0-9]*$ ]] || { echo "OUTSIDE REVIEW: OUTSIDE_REVIEW_WAIT_SECONDS and OUTSIDE_REVIEW_POLL_SECONDS must be whole seconds - not merging"; exit 1; }
fi

SHA=$(gh pr view "$PR" --json headRefOid -q .headRefOid || true)
is_sha "$SHA" || { echo "could not read a head SHA for PR #$PR (got '${SHA}')"; exit 1; }

# FORK PRs (2026-09-13). A contributor's head lives in their own repo, so two
# assumptions below break: the local-HEAD catch-up can never converge (measured
# on #1338 - "PR head never caught up with local HEAD", refusing a PR whose 21
# required checks were all green), and there IS no push-event run in this repo
# to gate on. Per the CI note in CLAUDE.md the events are exactly inverted: our
# own dev branch runs its lanes on the PUSH run and skips them on pull_request,
# while forks keep full pull_request lanes. So detect once and honour it in both
# places rather than hand-verifying every outside contribution, which is the
# thing this script exists to stop anyone doing by eye.
# An unreadable answer here is "" and therefore NOT "true", which takes the
# push path: for a fork that finds no push run and exits 1. Fail-closed by
# construction - the failure mode is refusing to merge, never merging unchecked.
IS_FORK=$(gh pr view "$PR" --json isCrossRepository -q '.isCrossRepository' 2>/dev/null || echo "")
HEAD_REF=$(gh pr view "$PR" --json headRefName -q '.headRefName' 2>/dev/null || echo "")
IS_BOT=$(gh pr view "$PR" --json author -q '.author.is_bot' 2>/dev/null || echo "")
# The same inversion applies to ANY head that is not our dev branch, not only a
# fork: a Dependabot branch lives in this repo, so isCrossRepository is false,
# but deploy.yml runs its lanes on the pull_request event there and never on a
# push. Gating such a PR on a push run refuses it however green it is (measured
# on #1392, 21 of 21 required contexts passing, no push run in existence). So
# the rule is the BRANCH, not the ownership: our dev branch gates on its push
# run, everything else on its pull_request run. An unreadable HEAD_REF is "",
# which is not the dev branch, so it takes the pull_request path and finds no
# run for a dev-branch SHA - still fail-closed, still refusing rather than
# merging something unchecked.
# Since 2026-12-08 the pull_request path is kept for a fork and a bot's PR
# (Dependabot) only. Our own PR from any other branch (a batch or hotfix
# branch) is gated on the push run of its head SHA like the dev branch: its
# pull_request run is not what main's tree-gate trusts, and a wait for a push
# run on a branch deploy.yml never runs push CI on held a merge 25 minutes for a
# run that never started (see PUSH RUN below, which refuses at once instead).
# An unreadable bot field is "", which is not "true": our own path, which
# refuses a SHA with no push run, so the failure mode is still refusing.
if [ "$IS_FORK" = "true" ] || [ "$IS_BOT" = "true" ]; then
  GATE_EVENT="pull_request"; GATE_BRANCH="$HEAD_REF"
  echo "PR #$PR head $HEAD_REF is ${IS_FORK:+fork=$IS_FORK }bot=$IS_BOT - gating on its pull_request run"
else
  GATE_EVENT="push"; GATE_BRANCH="$PUSH_CI_BRANCH"
fi

# The PR's head lags the push by a few seconds. Run right after `git push`
# (2026-08-25) this read the PREVIOUS head, judged its run, and refused - the
# fix was pushed and never merged. When the local checkout is on the PR branch
# and already pushed, insist the PR head has caught up with it first.
# It only applies when the local checkout IS the PR's head branch: merging a
# Dependabot PR from our own dev checkout compared two unrelated heads and
# refused forever (#1392). Same shape as the gate-event bug above, so the
# condition names the PR's head ref rather than assuming it.
if [ "$IS_FORK" != "true" ] && [ "$HEAD_REF" = "$BRANCH" ] && [ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)" = "$BRANCH" ]; then
  LOCAL=$(git rev-parse HEAD)
  if is_sha "$LOCAL" && [ "$LOCAL" != "$SHA" ]; then
    if [ "$(git rev-parse "origin/$BRANCH" 2>/dev/null || true)" = "$LOCAL" ]; then
      echo "PR head $SHA lags the pushed local head $LOCAL - waiting for GitHub to catch up"
      for _ in $(seq 1 18); do
        sleep 5
        SHA=$(gh pr view "$PR" --json headRefOid -q .headRefOid || true)
        [ "$SHA" = "$LOCAL" ] && break
      done
      [ "$SHA" = "$LOCAL" ] || { echo "PR head ($SHA) never caught up with local HEAD ($LOCAL) - not merging"; exit 1; }
    else
      echo "local HEAD $LOCAL is not pushed (origin/$BRANCH differs) - push first, or merge from a clean checkout"; exit 1
    fi
  fi
fi
echo "PR #$PR head $SHA on $GATE_BRANCH"

find_run() {
  gh run list --workflow "$WORKFLOW" --branch "$GATE_BRANCH" --event "$GATE_EVENT" --commit "$SHA" --limit 5 \
    --json databaseId -q '.[0].databaseId // empty' 2>/dev/null || true
}
RUN=""
if [ "$GATE_EVENT" = "push" ]; then
  # PUSH RUN. deploy.yml runs push CI only on $PUSH_CI_BRANCH and main, so a
  # head SHA never pushed to $PUSH_CI_BRANCH has no push run and never will:
  # refuse at once, naming the push that tests it. Only while that branch's
  # head on GitHub IS the SHA (a push seconds ago) is the run read again, for
  # at most a minute, since it appears a few seconds after the push.
  RUN=$(find_run)
  if [ -z "$RUN" ]; then
    CI_HEAD=$(gh api "repos/{owner}/{repo}/git/ref/heads/$PUSH_CI_BRANCH" -q '.object.sha' 2>/dev/null || true)
    if [ "$CI_HEAD" = "$SHA" ]; then
      for _ in $(seq 1 6); do sleep 10; RUN=$(find_run); [ -n "$RUN" ] && break; done
    fi
  fi
  if [ -z "$RUN" ]; then
    echo "no push-event run of '$WORKFLOW' exists for $SHA, and push CI runs only on $PUSH_CI_BRANCH and main - not merging."
    echo "push $SHA to $PUSH_CI_BRANCH to test it, then run this again"
    exit 1
  fi
else
  # A pull_request run can take a few seconds to appear after a push.
  for _ in $(seq 1 30); do
    RUN=$(find_run)
    [ -n "$RUN" ] && break
    sleep 10
  done
fi
[[ "$RUN" =~ ^[0-9]+$ ]] || { echo "no $GATE_EVENT-event run found for $SHA"; exit 1; }

# THE CHECKOUT. This checkout's helpers decide the merge, so it must be the
# tree that was tested: our own PR's head SHA. A fork's or a bot's head is
# never run here (its code would run with this machine's GitHub login), so for
# those the checkout must be main's head on GitHub instead.
HERE=$(git rev-parse --verify --quiet HEAD 2>/dev/null || true)
if [ "$GATE_EVENT" = "push" ]; then
  WANT="$SHA"; WHAT="the PR's tested head"
else
  WANT=$(gh api "repos/{owner}/{repo}/git/ref/heads/main" -q '.object.sha' 2>/dev/null || true)
  is_sha "$WANT" || { echo "could not read main's head on GitHub (got '${WANT}') - not merging"; exit 1; }
  WHAT="main's head (a fork's or a bot's tree is never run here)"
fi
if [ "$HERE" != "$WANT" ]; then
  echo "this checkout ($REPO_ROOT) is at ${HERE:-no commit}, not $WHAT $WANT - not merging."
  echo "Run it from a checkout at $WANT: git fetch origin && git checkout --detach $WANT && bash scripts/merge-on-green.sh $PR"
  exit 1
fi
echo "checkout $REPO_ROOT is at $WHAT $WANT"
echo "$GATE_EVENT run: $RUN (waiting)"

gh run watch "$RUN" --interval 30 >/dev/null 2>&1 || true
# Every test lane must have run AND passed. A skipped lane is not a passed lane.
LANES=$(gh run view "$RUN" --json jobs -q '.jobs[] | select(.name | test("^test(-|$)")) | "\(.name)=\(.conclusion)"' || true)
[ -n "$LANES" ] || { echo "$GATE_EVENT run $RUN has no test lanes - not merging"; exit 1; }
echo "$LANES" | sed 's/^/  /'
if [ "$(grep -vc '=success$' <<<"$LANES" || true)" != "0" ]; then
  echo "$GATE_EVENT run $RUN is NOT green on every test lane - not merging"
  exit 1
fi

# --admin is unavoidable (the ruleset requires a code-owner review and there is
# one owner), so it also bypasses the ruleset's REQUIRED STATUS CHECKS - which
# is how #949 merged with CodeQL red (2026-08-26). Enforce them here: read the
# required contexts from the ruleset and refuse unless each has a SUCCESS
# check run on the PR head and none is FAILURE/ERROR. Waits for pending ones.
REQUIRED=$(gh api "repos/{owner}/{repo}/rules/branches/main" -q '.[] | select(.type=="required_status_checks") | .parameters.required_status_checks[].context' 2>/dev/null || true)
[ -n "$REQUIRED" ] || { echo "could not read the ruleset's required checks - not merging"; exit 1; }
for i in $(seq 1 60); do
  ROLLUP=$(gh pr view "$PR" --json statusCheckRollup -q '.statusCheckRollup[] | "\(.name // .context)=\(.conclusion // .state)"' 2>/dev/null || true)
  MISSING=""; BAD=""
  while IFS= read -r ctx; do
    [ -n "$ctx" ] || continue
    # `|| true` is load-bearing: a required context ABSENT from the rollup
    # (CodeQL posts its named check a couple of minutes after the lanes) makes
    # this pipeline exit 1, and under set -e a failing assignment-substitution
    # kills the whole script SILENTLY - measured 2026-09-01, three runs in a
    # row died here with no message and "worked on retry" once CodeQL had
    # posted. Absent must mean MISSING-and-wait, which is this loop's whole job.
    line=$(echo "$ROLLUP" | grep -F "$ctx=" | tail -1 || true)
    case "$line" in
      *=SUCCESS|*=success) ;;
      *=FAILURE*|*=failure*|*=ERROR*|*=error*|*=CANCELLED*|*=cancelled*|*=TIMED_OUT*) BAD="$BAD $ctx" ;;
      *) MISSING="$MISSING $ctx" ;;
    esac
  done <<< "$REQUIRED"
  if [ -n "$BAD" ]; then echo "required check(s) FAILED on PR $PR:$BAD - not merging"; exit 1; fi
  [ -z "$MISSING" ] && break
  echo "waiting for required check(s):$MISSING"; sleep 30
done
[ -z "$MISSING" ] || { echo "required check(s) never completed:$MISSING - not merging"; exit 1; }
echo "every ruleset-required check is green on PR $PR"
# Mark the PR ready now, once CI is green and before the review gates read it:
# a draft cannot be merged. Readiness does not move the head; the merge below
# stays pinned to the tested SHA.
gh pr ready "$PR" >/dev/null 2>&1 || true

# SNARE. Snare (.claude/agents/snare-reviewer.md) is our local,
# read-only reviewer; it runs on the final head before the PR is merged, and the
# batch operator posts only the counts part of its summary block (BEGIN, Head,
# Snare, END; never the findings list) as a PR comment. Require that block
# for THIS SHA: only a comment from the repository's owner, a member or a
# collaborator counts, the newest block for the SHA decides, and it must parse
# exactly and read 0 everywhere (scripts/lib/snare-verdict.js). The block is
# posted before this script runs, so there is no wait: a failed read, a
# malformed block, a block for another SHA or none at all refuses here. The
# block is read and judged twice: here, and again right before the merge (after
# the outside review's wait, when one was asked for), so a newer block for the
# same SHA posted in between that no longer passes refuses the merge.
# One read of the PR's comments serves the Snare gate and the required reviews.
read_comments() {
  local raw
  raw=$(gh api "repos/{owner}/{repo}/issues/$PR/comments?per_page=100" --paginate 2>/dev/null) || raw=""
  PR_COMMENTS=$(printf '%s' "$raw" | jq -s -c -e 'if length > 0 and all(.[]; type == "array") then [.[][]] else error("not a list") end' 2>/dev/null) || PR_COMMENTS=""
  if [ -z "$PR_COMMENTS" ]; then
    echo "the PR's comments could not be read, so the review verdicts on $SHA cannot be checked - not merging"
    exit 1
  fi
}
snare_gate() {
  local out
  if ! out=$(printf '%s' "$PR_COMMENTS" | node "$SCRIPT_DIR/lib/snare-verdict.js" "$SHA"); then
    echo "${out:-SNARE: the verdict could not be read} - not merging."
    echo "Run Snare on $SHA, fix what it proves, and post its counts block (never the findings) in its own PR comment"
    echo "(a later comment that quotes or names its marker is read as a malformed block: post the block again after it);"
    echo "or merge without it on purpose: scripts/merge-on-green.sh $PR --no-snare"
    exit 1
  fi
  echo "$out"
}
# REQUIRED REVIEWS. The batch gate's other five reviews (Devil, money and
# security, copy rules, performance and operations, merge integrity) must each
# be recorded for THIS SHA, reading SHIP with nothing to fix, in one block of
# verdicts and counts (scripts/lib/required-reviews.js). A release once merged
# with four of them never run, because nothing here asked. Read twice like
# Snare's block; no flag skips it, --no-snare included.
# The block records a verdict for THIS SHA; it does not ask for a review to
# start over. A review that read an earlier head reads the changes since, in
# its own area, and gives its verdict on this one. The outside review (below)
# is not one of the five and has no line in the block: it is asked for only
# with --outside-review, once for a release, and never a second time.
# THE OWNER'S OVERRIDE (--no-reviews, off by default). A PR the batch gate does
# not cover (a dependency update, a docs-only change, an urgent fix) has no five
# reviews to record, and the two ways left were a block posted for reviews that
# never ran or a merge outside this script, which drops the green CI and the
# SHA pin. With --no-reviews AND MERGE_NO_REVIEWS_PR naming this PR (checked
# above), a PR with no reviews block merges without one and the run says so
# loudly, twice. Everything else holds: green CI on the SHA, Snare's clean
# block (it cannot be combined with --no-snare), no request for changes, the
# merge pinned to the SHA.
# THE OVERRIDE NEVER SETS ASIDE A BLOCK THAT IS POSTED. The block is read under
# it too, at both reads, and the override covers one answer only: no reviews
# block from the owner, a member or a collaborator anywhere on the PR (the
# reader's exit 3). A recorded verdict that is not clean (a block for this SHA
# reading DO NOT SHIP once merged past the override), a block that cannot be
# read, and a block that names another head all refuse: a PR that carries a
# reviews block is one the reviews cover, so they are recorded for this head.
required_reviews_gate() {
  local out rc=0
  out=$(printf '%s' "$PR_COMMENTS" | node "$SCRIPT_DIR/lib/required-reviews.js" "$SHA") || rc=$?
  if [ "$rc" = "0" ]; then
    echo "$out"
    if [ "$NO_REVIEWS" = "1" ]; then echo "REQUIRED REVIEWS: --no-reviews set nothing aside: the reviews block for $SHA was read, and it passes"; fi
    return 0
  fi
  # The one answer the override sets aside, held to both of the reader's signs:
  # its exit 3 and its own sentence. Any other failure of the read refuses.
  if [ "$NO_REVIEWS" = "1" ] && [ "$rc" = "3" ] && [[ "$out" == "REQUIRED REVIEWS: no reviews block was posted on the PR"* ]]; then
    echo "################################################################"
    echo "## --no-reviews: the OWNER chose to merge PR #$PR WITHOUT the"
    echo "## reviews block on $SHA (none is posted on the PR)."
    echo "## Devil, money and security, copy rules, performance and"
    echo "## operations and merge integrity were NOT checked here."
    echo "################################################################"
    return 0
  fi
  echo "${out:-REQUIRED REVIEWS: the verdicts could not be read} - not merging."
  if [ "$NO_REVIEWS" = "1" ]; then
    echo "--no-reviews sets aside only a PR that carries no reviews block. This read did not answer that, so the override does not merge past it."
  fi
  echo "Record each review named above for $SHA, then post the reviews block (verdicts and counts, never the findings) in its own PR comment."
  echo "A review that read an earlier head reads only the changes since, in its own area; one that never ran runs now."
  exit 1
}
read_comments
if [ "$NO_SNARE" = "1" ]; then
  echo "################################################################"
  echo "## --no-snare: the OWNER chose to merge PR #$PR WITHOUT a"
  echo "## Snare verdict on $SHA. Nothing below checked it."
  echo "################################################################"
else
  snare_gate
fi
required_reviews_gate

# REVIEWS. A review of THIS head SHA in state CHANGES_REQUESTED, by anyone (a
# person or an app), refuses the merge; a later COMMENTED or APPROVED review of
# the same SHA does not clear it (a dismissed review reads DISMISSED and no
# longer counts). --admin below bypasses the ruleset's own review rule, so this
# is the check. A review of an older SHA says nothing about this head. Like the
# Snare gate, it is read twice (here and right before the merge), and a failed
# or unparsable read refuses: no flag skips it, and the way past a request for
# changes is to address it and have it dismissed or re-reviewed.
review_gate() {
  local raw list cr
  raw=$(gh api "repos/{owner}/{repo}/pulls/$PR/reviews?per_page=100" --paginate 2>/dev/null) || raw=""
  list=$(printf '%s' "$raw" | jq -s -c -e 'if length > 0 and all(.[]; type == "array") then [.[][]] else error("not a list") end' 2>/dev/null) || list=""
  if [ -z "$list" ]; then
    echo "REVIEWS: the PR's reviews could not be read, so a request for changes on $SHA cannot be ruled out - not merging"
    exit 1
  fi
  cr=$(printf '%s' "$list" | jq -r --arg sha "$SHA" '[.[] | select(.commit_id == $sha and .state == "CHANGES_REQUESTED") | "\(.id) by \(.user.login // "unknown")"] | join(", ")' 2>/dev/null) || {
    echo "REVIEWS: the PR's reviews could not be parsed - not merging"; exit 1; }
  if [ -n "$cr" ]; then
    echo "REVIEWS: changes requested on $SHA (review $cr) - not merging"
    exit 1
  fi
  echo "REVIEWS: no review of $SHA requests changes"
}
review_gate

# OUTSIDE REVIEW (on request only: --outside-review). By default nothing waits
# for an outside reviewer. With the flag, this waits for the outside reviewer's
# verdict on THIS head SHA, as an app that posts its review as a GitHub user and
# publishes no check run (so no required check can hold a merge for it). Its
# names are configuration, never written here: OUTSIDE_REVIEW_BOT (its login),
# OUTSIDE_REVIEW_SUMMARY_MARKER (the text that marks its pinned summary comment)
# and, optional, OUTSIDE_REVIEW_BILLING_MARKER (the text of its "could not run"
# comment). The flag with the login or the summary marker unset is refused
# before anything is read.
# The wait is bounded (OUTSIDE_REVIEW_WAIT_SECONDS, default 1800). Two readings,
# both pinned to the head SHA:
#   - its PR reviews whose commit_id is the head SHA: ANY of them in state
#     CHANGES_REQUESTED refuses (a later COMMENTED review does not clear it),
#     and a Critical or High finding in any of their bodies or their review
#     comments ("**Severity:** HIGH") refuses;
#   - the pinned summary comment (the summary marker), whose
#     "Review N on this PR · `<sha>`" line must name the head SHA and which must
#     say "No open security findings": ANY item under "To fix before merging"
#     refuses whatever its severity (a MEDIUM listed there once merged past an
#     older Critical-or-High rule), the refusal names the count and severities,
#     and a summary of the head SHA in neither known form refuses as unreadable
#     (scripts/lib/outside-review-summary.js). A clean review posts only this.
# A review of the head SHA merges only beside a summary of the same SHA; a
# summary that is missing or names an older SHA keeps waiting and then refuses.
# Once the summary names the head SHA, the reviews are read again, so a
# verdict that landed between the two reads still refuses. A failed or
# unparsable gh read is "not yet": the wait goes on, and a wait that ends on
# one refuses and names it.
# A review or summary of an older SHA does not count. A could-not-run comment
# counts only when it was posted after the head commit's committer date (an
# old one says nothing about this push). No verdict in time, or the reviewer
# saying it could not run, stops here for the owner.
# grep -c reads all of its input: under pipefail, grep -q would quit at the
# first match and the writer's SIGPIPE would fail the pipeline, reading a
# Critical or High finding as clean.
or_high() { local n; n=$(grep -Eic '\*\*Severity:\*\*[[:space:]]*(CRITICAL|HIGH)([^A-Za-z]|$)|\*\*(CRITICAL|HIGH)\*\*' || true); [ "${n:-0}" -gt 0 ]; }
if [ "$OUTSIDE_REVIEW" = "1" ]; then
  # The head commit's committer date, the floor for a could-not-run comment.
  # Unreadable: no such comment counts, and the wait runs its course.
  HEAD_DATE=$(gh api "repos/{owner}/{repo}/commits/$SHA" --jq '.commit.committer.date' 2>/dev/null || true)
  [[ "$HEAD_DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || HEAD_DATE=""
  # One list read: gh's whole output is captured first, then parsed into one
  # array of the reviewer's entries. A failed or unparsable read prints nothing
  # and returns 1, so the caller treats it as "not yet", never as an empty list.
  or_list() {
    local raw
    raw=$(gh api "$1" --paginate 2>/dev/null) || return 1
    printf '%s' "$raw" | jq -s -c -e --arg bot "$OR_BOT" 'if all(.[]; type == "array") then [.[][] | select(.user.login == $bot)] else error("not a list") end' 2>/dev/null
  }
  # Reads the reviewer's reviews of the head SHA and refuses on changes requested
  # or a Critical or High finding in them or their comments. Sets RID and RSTATE.
  # Returns 1 when a read fails or cannot be parsed (the caller keeps waiting).
  or_check_reviews() {
    local all headreviews rids cr rcomments
    RID=""; RSTATE=""
    all=$(or_list "repos/{owner}/{repo}/pulls/$PR/reviews") || { OR_READ_FAIL="reviews"; return 1; }
    headreviews=$(printf '%s' "$all" | jq -c --arg sha "$SHA" '[.[] | select(.commit_id == $sha)]' 2>/dev/null) || { OR_READ_FAIL="reviews"; return 1; }
    [ "$(printf '%s' "$headreviews" | jq -r 'length')" = "0" ] && return 0
    rids=$(printf '%s' "$headreviews" | jq -c '[.[].id]')
    printf '%s' "$rids" | jq -e 'all(.[]; type == "number")' >/dev/null 2>&1 || { echo "an outside review of $SHA has an unreadable id ($rids) - not merging"; exit 1; }
    RID=$(printf '%s' "$headreviews" | jq -r 'last | .id'); RSTATE=$(printf '%s' "$headreviews" | jq -r 'last | .state')
    cr=$(printf '%s' "$headreviews" | jq -r '[.[] | select(.state == "CHANGES_REQUESTED") | .id] | first // empty')
    if [ -n "$cr" ]; then echo "the outside reviewer requested changes on $SHA (review $cr) - not merging"; exit 1; fi
    rcomments=$(or_list "repos/{owner}/{repo}/pulls/$PR/comments") || { OR_READ_FAIL="review comments"; return 1; }
    rcomments=$(printf '%s' "$rcomments" | jq -r --argjson rids "$rids" '[.[] | select(.pull_request_review_id as $r | any($rids[]; . == $r)) | .body // ""] | join("\n")')
    if { printf '%s' "$headreviews" | jq -r '.[].body // ""'; printf '%s\n' "$rcomments"; } | or_high; then
      echo "the outside review reports a Critical or High finding on $SHA (review $RID) - not merging"; exit 1
    fi
    OR_NO_REVIEW=0
  }
  # Deadline check, then one poll interval. Returns 1 once the wait is spent.
  or_next() {
    [ "$waited" -ge "$OR_WAIT_SECONDS" ] && return 1
    echo "waiting for the outside review of $SHA (${waited}s of ${OR_WAIT_SECONDS}s)"
    sleep "$OR_POLL_SECONDS"; waited=$((waited + OR_POLL_SECONDS))
  }
  OR_OK=""; OR_NO_REVIEW=1; OR_READ_FAIL=""
  waited=0
  while :; do
    OR_WHY="no outside review of $SHA arrived within ${OR_WAIT_SECONDS}s"; OR_READ_FAIL=""
    if ! or_check_reviews; then
      OR_WHY="the last read of the outside reviewer's $OR_READ_FAIL on PR $PR failed or could not be parsed, so its verdict on $SHA cannot be read"
      or_next || break; continue
    fi
    if ! COMMENTS=$(or_list "repos/{owner}/{repo}/issues/$PR/comments"); then
      OR_READ_FAIL="PR comments"
      OR_WHY="the last read of the outside reviewer's PR comments on PR $PR failed or could not be parsed, so its summary of $SHA cannot be read"
      or_next || break; continue
    fi
    # The summary's verdict (scripts/lib/outside-review-summary.js): exit 0
    # passes, 3 is "not yet" (missing, or it names an older commit), anything
    # else refuses: ANY item under "To fix before merging", whatever its
    # severity, a Critical or High mark, or a summary of $SHA in neither known form.
    SUMCODE=0
    SUMOUT=$(printf '%s' "$COMMENTS" | node "$SCRIPT_DIR/lib/outside-review-summary.js" "$SHA" "$OR_BOT" "$OR_SUMMARY_MARKER") || SUMCODE=$?
    if [ "$SUMCODE" != "0" ] && [ "$SUMCODE" != "3" ]; then
      echo "OUTSIDE REVIEW: ${SUMOUT:-its summary of $SHA could not be read} - not merging."
      echo "Fix every item it lists. The outside review is asked for once for a release, not again:"
      echo "Snare re-checks the fixes on the new head, the reviews are recorded for it, and it merges"
      echo "without the flag, as by default: scripts/merge-on-green.sh $PR"
      exit 1
    fi
    if [ "$SUMCODE" = "0" ]; then
      # A review can land between the first read and the summary read: read the
      # reviews of $SHA once more, so the merge never outruns a late verdict.
      if ! or_check_reviews; then
        OR_WHY="the re-read of the outside reviewer's $OR_READ_FAIL on PR $PR failed or could not be parsed, so its verdict on $SHA cannot be confirmed"
        or_next || break; continue
      fi
      if [ -n "$RID" ]; then OR_OK="outside review $RID of $SHA: $RSTATE, and its summary of $SHA: nothing to fix before merging"
      else OR_OK="outside review summary of $SHA: nothing to fix before merging"; fi
      break
    fi
    if [ -n "$RID" ]; then
      OR_WHY="the outside reviewer reviewed $SHA (review $RID), but its pinned summary comment is ${SUMOUT:-missing}, so its verdict on $SHA cannot be read"
    fi
    if [ -n "$OR_BILLING_MARKER" ] && [ -n "$HEAD_DATE" ] && printf '%s' "$COMMENTS" | jq -e --arg since "$HEAD_DATE" --arg m "$OR_BILLING_MARKER" '[.[] | select((.body | contains($m)) and ((.created_at // "") > $since))] | length > 0' >/dev/null 2>&1; then
      OR_WHY="the outside reviewer says it could not review this PR, after $SHA was committed; no review of $SHA exists"; OR_NO_REVIEW=0; break
    fi
    or_next || break
  done
  if [ -z "$OR_OK" ]; then
    echo "OUTSIDE REVIEW: $OR_WHY - not merging."
    if [ "$OR_NO_REVIEW" = "1" ] && [ -z "$OR_READ_FAIL" ]; then
      echo "The outside reviewer may not re-review commits pushed after the PR was opened, so a review of this head may never come."
    fi
    echo "The owner decides. If no outside review has read this release, ask for one of $SHA and run this again."
    echo "If one already read an earlier head, do not re-request it: Snare re-checks its fixes on this head,"
    echo "and it merges without the flag, as by default: scripts/merge-on-green.sh $PR"
    exit 1
  fi
  echo "$OR_OK"
fi

# The markers job on MAIN rescans every subject in the push range, and a merge
# whose range carries a subject it rejects leaves deploy and publish SKIPPED on
# a run that is otherwise green - the change is merged and not shipped, which is
# the class of bug an unconditional deploy on main exists to prevent. The PR
# lanes never look at the branch's own subjects, so the first reading is the one
# after the merge. Read them here, where the merge can still be stopped.
# Measured 2026-09-22: PR #1454 merged green and its main run failed markers on a
# 76-character subject, so neither prod nor npm received it.
if [ -f scripts/test-commit-message-framing.js ]; then
  if ! COMMIT_RANGE="origin/main..$SHA" node scripts/test-commit-message-framing.js; then
    echo "commit subjects on PR $PR would fail the markers job on main - reword them before merging"
    exit 1
  fi
fi

# A money journal entry kept only on a container's local disk dies with that
# container, and the merge replaces every container. Production publishes one
# word for it (ledgerDeadLetter.status on /api/gateway-status, src/ledger-mirror.js):
# "local" and "stuck" mean an entry is waiting outside the shared stores, so
# stop here and let the replay or the operator clear it first. An unreadable
# word is not a verdict: the deploy job's quiet gate (scripts/deploy-quiet-gate.js)
# holds on the same two words and is the enforcement.
DL=$(curl -s --max-time 10 "${TARGET_URL:-https://agent402.tools}/api/gateway-status" 2>/dev/null | jq -r '.ledgerDeadLetter.status // empty' 2>/dev/null || true)
case "$DL" in
  local|stuck) echo "production ledgerDeadLetter reads '$DL' (a money journal entry is waiting on a container's local disk) - not merging"; exit 1 ;;
  "") echo "could not read production's ledgerDeadLetter word; continuing (the deploy job's quiet gate holds on it)" ;;
  *) echo "production ledgerDeadLetter: $DL" ;;
esac

# Snare's block and the reviews are read and judged again: a block or a review
# of this SHA posted since the first read decides now (see SNARE and REVIEWS).
read_comments
if [ "$NO_SNARE" != "1" ]; then
  echo "re-reading Snare's block for $SHA before merging"
  snare_gate
fi
echo "re-reading the required reviews of $SHA before merging"
required_reviews_gate
echo "re-reading the reviews of $SHA before merging"
review_gate

# Pinned to the tested SHA: if the branch moved since, gh refuses and we stop.
gh pr merge "$PR" --merge --admin --match-head-commit "$SHA"
MERGE=$(gh pr view "$PR" --json mergeCommit -q '.mergeCommit.oid // empty' || true)
is_sha "$MERGE" || { echo "merged, but could not read the merge commit (got '${MERGE}'); check gh pr view $PR"; exit 1; }
echo "merged: ${MERGE:0:8}"

# Keep the dev branch from stranding work that reached main another way (the
# 2026-10-04 incident: old dev commits blocked a later merge on main's subject
# check). Moves the branch only when merging it would change nothing on main;
# otherwise it says why and leaves it. Never fails the merge.
# It runs when this script ends, after main's run is watched: the sync push starts a
# full test run on the dev branch, and started first it took the runner slots main's
# deploy job was waiting for (the account's concurrent-job cap).
trap 'bash scripts/sync-dev-branch.sh "$BRANCH" || echo "dev sync: did not run cleanly; check $BRANCH by hand"' EXIT

# Main deploys unconditionally. Report the run and, separately, what prod says:
# the job can be red for a Railway race while prod is correct, and the reverse
# has happened too, so the build hash on /health is the only proof.
MAIN=""
for _ in $(seq 1 30); do
  MAIN=$(gh run list --workflow "$WORKFLOW" --branch main --event push --commit "$MERGE" --limit 5 \
         --json databaseId -q '.[0].databaseId // empty' 2>/dev/null || true)
  [ -n "$MAIN" ] && break
  sleep 10
done
[[ "$MAIN" =~ ^[0-9]+$ ]] || { echo "no main run found for ${MERGE:0:8} yet; check gh run list"; exit 0; }
echo "main run: $MAIN (waiting)"
gh run watch "$MAIN" --exit-status --interval 30 >/dev/null 2>&1 && echo "main run green" || echo "main run NOT green (may be a Railway race - trust /health below)"
H=""
for _ in $(seq 1 60); do
  H=$(curl -s --max-time 8 "${TARGET_URL:-https://agent402.tools}/health" || true)
  if grep -q "\"build\":\"${MERGE:0:7}\"" <<<"$H"; then echo "PROD: $H"; exit 0; fi
  sleep 10
done
echo "prod did not report ${MERGE:0:7} within 10 min; last: $H"
exit 1
