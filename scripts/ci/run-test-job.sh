#!/usr/bin/env bash
# Runs deploy.yml's `test` job locally, step by step, the way CI does
# (scripts/ci/run-test-job.js; --list shows the plan, --only <text> narrows it).
set -euo pipefail
exec node "$(dirname "$0")/run-test-job.js" "$@"
