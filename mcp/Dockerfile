# Dockerfile for the agent402-mcp stdio server - written for Glama's built-
# server evaluation (glama.ai clones the repo and builds this from the REPO
# ROOT, so every COPY is mcp/-prefixed; local build: docker build -f
# mcp/Dockerfile .). Their check only needs the server to start and answer
# MCP introspection over stdio - it does so keyless (the catalog loads from
# the hosted API; payment credentials are only read when a paid call is
# attempted).
#
# Kept in mcp/ ON PURPOSE: a repo-root Dockerfile would be auto-detected by
# Railway and silently replace the Railpack build that deploys production.
#
# Same hardening as the root Dockerfile.mcp (scripts/test-mcp-dockerfiles.js
# holds the two to it): the base pinned by digest, dependency install with no
# lifecycle scripts, and the server run as the unprivileged `node` user.
FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
COPY mcp/package.json mcp/package-lock.json ./
# --ignore-scripts: the mcp deps are pure JS, so no dependency lifecycle
# script needs to run during install and none can execute during it.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
# The image carries its license text and says what it is (OCI annotations).
LABEL org.opencontainers.image.title="agent402-mcp" \
      org.opencontainers.image.vendor="Havok Holdings LLC" \
      org.opencontainers.image.licenses="MIT"
COPY mcp/LICENSE ./LICENSE
# Every file index.js imports (scripts/test-mcp-dockerfiles.js checks this list).
COPY mcp/index.js mcp/async-job.js mcp/known-assets.js mcp/networks.js mcp/output-schemas.js mcp/discovery.js mcp/pow-solver.js mcp/wallet-key.js mcp/config-dir.js mcp/spend-ledger.js mcp/key-store.js mcp/media-output.js mcp/setup.js mcp/wallet-new.js mcp/login.js mcp/init.js mcp/stdio-call.js mcp/listing-text.js mcp/listing-screen.js mcp/spread-safe.js mcp/hidden-chars.js mcp/seller-text.js mcp/seller-words.js mcp/tool-fingerprint.js mcp/quoted-from.js mcp/required-fields.js mcp/local-files.js mcp/README.md mcp/outside-caps.js mcp/pay-any.js mcp/seller-check.js mcp/receipt-log.js mcp/install-id.js mcp/mpp-pay.js mcp/link-pay.js mcp/x402-schemes.js mcp/mpp-session-pay.js mcp/solana-rpc.js mcp/held-payments.js mcp/unread.js mcp/whole-answer.js mcp/staged-write.js mcp/delivery.js mcp/fund-link.js mcp/settings.js mcp/wallet-balance.js ./
# The stdio server writes nothing to disk, so the copied files stay root-owned
# and world-readable and no ownership fixup is needed.
USER node
# stdio transport: the MCP client speaks JSON-RPC over stdin/stdout.
ENTRYPOINT ["node", "index.js"]
