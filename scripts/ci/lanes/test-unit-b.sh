# Test list for the test-unit-b lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-unit-b N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (15 scripts, one process each)
# PoW solve roundtrip (paid-mode boot, honest solver unlocks /api/hash, replay rejected)
t node scripts/test-pow-solve-roundtrip.js
# Tool-page PoW snippets (paid-mode boot, every GET snippet sends its documented input and answers 200)
t node scripts/test-tool-page-pow-snippet.js
# Cold start (a wallet-less agent reaches its first call from the docs alone)
t node scripts/test-coldstart.js
# Idempotency (opt-in safe retry of paid/proven calls; boots paid-mode)
t node scripts/test-idempotency.js
# A paid tool call carrying a conditional or range header is a full 200, settled and booked once (stub facilitator; a free document keeps its 304)
t node scripts/test-paid-full-answer.js
# Gateway response cache paid with the stock x402 client: the payer's paid repeat is a cache hit, not settled; another wallet's is charged (paid boot, stub facilitator and upstreams)
t node scripts/test-gateway-cache-paid-path.js
# agent402-model-provider's proxy on a paid boot: chat, Responses and Messages paid from a 0600 wallet file; per-call and daily caps on the signed amount; no x402 client under a cap is refused (stub facilitator and upstream)
t node scripts/test-model-provider-paid.js
# The URL tools and the memory family write one call-log row per call, final status (free and paid boots, stub facilitator, loopback-only fetch)
t node scripts/test-bespoke-call-log.js
# Large-body routes: no compressed body, no unpaid body over 100 KB read unless priced from it, one in-flight byte budget (boots paid-mode on port 0)
t node scripts/test-large-body-gate.js
# Ambiguous request framing (two lengths, a length beside chunked, odd transfer codings, bad chunks, bare LF, folded lines) is refused over a raw socket and leaves no second request to answer, and neither does an answer sent before its body is read (boots paid-mode on port 0)
t node scripts/test-request-framing.js
# A new server answers its own pages 200 while its index warms and while its event loop is held: from the kept copies, the stats page without the figure still being read (boots paid-mode on port 0)
t node scripts/test-boot-pages.js
# An unpaid request with an input the handler can only refuse reads its 400 before the 402; every route still answers an empty request and its own example the 402 (paid and free boots on port 0, stub facilitator)
t node scripts/test-unpaid-input-check.js
# Error answers in one shape: an unparseable body, an unknown credits key, an unread Authorization, a refused proof of work, an over-long query, an unknown value for a listed option (paid and free boots on port 0)
t node scripts/test-error-answers.js
# The free tier's limit is stated with its numbers on /faq and /how-to-pay and in the 429 body (limit, window, retryAfterSeconds), read from the limiter's constants (paid boot on port 0 with a small limit)
t node scripts/test-free-limit-copy.js
# One chain count and list: the derived copy, the tokens and the rendered pages follow the live offer before and after a gated rail joins it; no typed count, none read from RAILS.length (offline)
t node scripts/test-rail-count-one-source.js

# @step 2: Offline suites (8 scripts, one process each)
# /.well-known/glama.json maintainer email env pass-through (with + without override)
t node scripts/test-glama-manifest.js
# Skill-pack invariants (toolSlugs resolve in catalog; substitution renders)
t node scripts/test-skill-packs.js
# /health flag shape contract (every documented flag present + boolean-typed)
t node scripts/test-health-flags.js
# /skills/<slug> contract (every pack renders workflow + tools + claudePrompt + JSON-LD)
t node scripts/test-skill-page-contract.js
# Pack page snippet: every pack's "Call it directly" arguments pass its own checks (optional args with no example left out)
t node scripts/test-pack-snippets.js
# Pack fixtures: /skills/<pack>/fixture input, steps and step results come from the catalog; no price, not a live run
t node scripts/test-skill-fixtures.js
# /skills/<slug> reading budget: lead at most 40 prose words, body at most 250, steps at most 20; price, derivation, proof-of-work fact, tool table and attribution kept (port-0 boot)
t node scripts/test-pack-page-words.js
# Discovery self-consistency route references: punctuation after a path is not part of it; a failure line says the route is not registered
t node scripts/test-self-consistency-refs.js
