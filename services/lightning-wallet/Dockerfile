# The Lightning wallet service (services/lightning-wallet): the only image
# that holds the wallet SDK. Built with this directory as its context
# (Railway root directory services/lightning-wallet), so nothing of the main
# server is in it and the main image never carries the SDK.
#
# Base pinned by DIGEST, the same Node patch as every other image
# (scripts/test-dockerfile-node-patch.js). Runs as the node user: there is no
# volume and nothing that needs root.
FROM node:24.24.0-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
# A failed npm ci prints the tail of npm's debug log before the build fails
# with npm's own exit code.
RUN { npm ci --omit=dev || { s=$?; echo "npm ci failed (exit $s); npm debug log:" >&2; \
      for f in "${HOME:-/root}"/.npm/_logs/*-debug-0.log; do [ -f "$f" ] && tail -n 200 "$f" >&2; done; exit $s; }; } \
  && npm cache clean --force

COPY server.js app.js auth.js spark-adapter.js ./

# Strip setuid/setgid bits (same hardening as the other images).
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

USER node
EXPOSE 8080
CMD ["node", "server.js"]
