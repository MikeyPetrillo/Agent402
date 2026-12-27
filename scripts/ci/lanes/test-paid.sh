# Test list for the test-paid lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-paid N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (8 scripts, one process each)
# Every skill-pack prompt names a tool its own server lists (catalog.call) with params that fit the pack, on the hosted connector and the npm server, each told how a call is paid there; pack prose names only served slugs (paid boot, offline)
t node scripts/test-pack-prompt-calls.js
# Every code block in every SKILL.md and plugin README runs as printed against a paid boot: an empty wallet stops at the funding 402, never at a refused setup; the plugin's pay path through the npm server (offline)
t node scripts/test-skill-snippets.js
# MCP Skills on /mcp (io.modelcontextprotocol/skills behind MCP_SKILLS - advertised to every client while on, manifests verify, prompts unchanged - offline)
t node scripts/test-mcp-skills.js
# MCP Tasks on /mcp (io.modelcontextprotocol/tasks - handle then poll to completed, failures never a silent empty success, cancel aborts the paid run, restart resolves orphans,
t node scripts/test-mcp-tasks.js
# A task orphaned by a restart reads its payment from the sales ledger: charged, not charged, or neither claim, and a found sale is booked once (offline)
t node scripts/test-mcp-task-orphan-charge.js
# PostHog funnel (discovery→402→settlement capture; paid-mode boot vs mock facilitator — offline)
t node scripts/test-posthog-funnel.js
# Split equivalence harness: two captures of one tree read clean; swapped route registrations and a changed 402 field are each caught (boots free and paid servers - offline)
t node scripts/split-equivalence.js --self-test
# Every listed route is buyable on every leg its 402 sells it on: each accept read by the shared client guard, paid with the keep-alive's, the listing pass's (tagged settle-via included) and the canary's clients and the rig's Stellar and Algorand payments, settled 200 at the stub facilitators, and the answer inside the job record and replay store, a worst-case clip included (paid boot, stub facilitators and upstreams - offline)
t node scripts/test-every-route-buyable.js
