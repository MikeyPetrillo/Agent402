# Test list for the test-unit-c lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-c N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (8 scripts, one process each)
# upto scheme ships dark, refuses what it cannot price
t node scripts/test-upto-scheme.js
# upto gas sponsoring and Arc upto: declared only when switched on and listed by the facilitator
t node scripts/test-upto-gas-sponsoring.js
# sponsored Permit2 approvals: refused unless declared, a daily cap, booked only when the settle is asked (real middleware, stub facilitator)
t node scripts/test-upto-gas-budget.js
# EVM preflights refuse non-string payload fields and pin the upto permit rules
t node scripts/test-evm-preflight-inputs.js
# x402 payment channels (batch-settlement) and the media work meter: dark by default, draw-down, refusals, claim and refund
t node scripts/test-batch-settlement.js
# x402 payment channels: a hung-up channel call is credited back only on a granted forgiveness ticket; past the budget, on a lasting effect or with no ticket it keeps its charge and is booked as owed, once per request (boots paid servers - offline)
t node scripts/test-batch-hangup.js
# MPP session payments (tempo/session): the real gate and mppx method paid by a stock client over a fake channel escrow; open, call, close, settle, a hold kept only on a final 200, replay, two calls at once, forged vouchers, caps that drop only the session offer, a payer's own close, a restart (offline)
t node scripts/test-mpp-sessions.js
# batch-settlement readiness: the /supported reader against a stub (its live probe is operator-run)
t node scripts/test-batch-settle-harness.js

# @step 2: Media suites on the image's ffmpeg (5 scripts, one process each)
# Each runs inside the Dockerfile's runtime base with that image's apt ffmpeg (scripts/ci/image-ffmpeg.sh run; the image is built by the secretless step before this one; scripts/test-image-ffmpeg.js holds the two on one base), since the runner's ffmpeg is Ubuntu's
t bash scripts/ci/image-ffmpeg.sh run node scripts/test-video-join.js
t bash scripts/ci/image-ffmpeg.sh run node scripts/test-ffmpeg-novideo.js
t bash scripts/ci/image-ffmpeg.sh run node scripts/test-media.js
t bash scripts/ci/image-ffmpeg.sh run node scripts/test-answer-cap.js
t bash scripts/ci/image-ffmpeg.sh run node scripts/test-stt-cap.js
