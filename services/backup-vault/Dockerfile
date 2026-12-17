# The backup vault job (scripts/backup-vault.js): a scheduled service of its
# own that copies each complete nightly backup into a bucket the server can
# only read, and restores the newest one into a throwaway Postgres every
# month. Built from the repository root (Railway root directory /, service
# variable RAILWAY_DOCKERFILE_PATH=services/backup-vault/Dockerfile) so it
# runs the server's own backup and restore modules; it carries src/ and the
# two scripts the job imports, with pg as its one package.
#
# Base pinned by DIGEST, the same Node patch as every other image
# (scripts/test-dockerfile-node-patch.js). The Postgres server binaries are
# for the drill's throwaway cluster only: no cluster is created at install,
# none runs between jobs, and the job starts and removes its own. Runs as the
# node user (initdb refuses root); there is no volume and no listening port.
FROM node:24.24.0-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

WORKDIR /app
ENV NODE_ENV=production

RUN mkdir -p /etc/postgresql-common/createcluster.d \
  && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.d/no-main-cluster.conf \
  && apt-get update && apt-get install -y --no-install-recommends postgresql \
  && rm -rf /var/lib/apt/lists/*

COPY services/backup-vault/package.json services/backup-vault/package-lock.json ./
# A failed npm ci prints the tail of npm's debug log before the build fails
# with npm's own exit code.
RUN { npm ci --omit=dev || { s=$?; echo "npm ci failed (exit $s); npm debug log:" >&2; \
      for f in "${HOME:-/root}"/.npm/_logs/*-debug-0.log; do [ -f "$f" ] && tail -n 200 "$f" >&2; done; exit $s; }; } \
  && npm cache clean --force

COPY src/ ./src/
COPY scripts/backup-vault.js scripts/state-restore.js ./scripts/

# Strip setuid/setgid bits (same hardening as the other images).
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

USER node
CMD ["node", "scripts/backup-vault.js"]
