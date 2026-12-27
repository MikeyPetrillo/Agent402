# Infra hardening (audit A402-01/06 + mutable-artifacts). The server runs as
# the unprivileged node user, reached through a root entrypoint that drops to
# node with gosu (below), not a Dockerfile USER: a volume mounted at /data
# arrives owned by root, and the entrypoint chowns it to node first when one is
# there. The hosted service runs with no volume (its state is in Postgres and
# Redis), so there the entrypoint only drops privileges; a self-hosted deploy
# that mounts /data keeps working. See the Security-Model wiki page.
#
# Base image pinned by DIGEST for reproducible builds and CVE traceability
# (audit: "mutable deployment artifacts"). node:24-slim = 24.24.0-slim, the
# December 2026 security release on the Node 24 LTS line (moved from
# 24.22.3-slim on 2026-12-10). All five slim Dockerfiles share this digest;
# the tollbooth image runs the same patch on alpine
# (scripts/test-dockerfile-node-patch.js keeps every node base on one patch).
# Re-pin after a deliberate base bump with:
#   docker pull node:24-slim
#   docker inspect --format='{{index .RepoDigests 0}}' node:24-slim
# (or, without docker: registry.hub.docker.com/v2/repositories/library/node/tags/24-slim -> .digest)
#
# The dependency install runs in a builder stage that has a compiler (python3,
# make, g++): `npm ci` from the lockfile builds native addons from source (it
# runs better-sqlite3's node-gyp build even though the package ships
# prebuilds), and the runtime image gets only the resulting node_modules, no
# compiler and no npm cache.
FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS deps
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# A failed npm ci prints the tail of npm's debug log before the build fails
# with npm's own exit code (scripts/test-dockerfile-npm-log.js).
RUN { npm ci --omit=dev || { s=$?; echo "npm ci failed (exit $s); npm debug log:" >&2; \
      for f in "${HOME:-/root}"/.npm/_logs/*-debug-0.log; do [ -f "$f" ] && tail -n 200 "$f" >&2; done; exit $s; }; } \
  && node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"

FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app
ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
# ffmpeg powers the audio tools (normalize/convert/info); gosu drops privileges
# at startup (see the entrypoint). Installed alongside Chromium's deps.
RUN npx playwright install --with-deps chromium \
  && apt-get update && apt-get install -y --no-install-recommends ffmpeg gosu \
  && rm -rf /var/lib/apt/lists/* \
  # sanity-check gosu works (it silently no-ops on a broken install)
  && gosu node true \
  # A402-06 / CVE-2026-8461 (FFmpeg MagicYUV) build gate: the audio toolchain
  # MUST be present — a base-image drift that drops ffmpeg/ffprobe should FAIL
  # the build loudly, not ship an image that 500s every media tool. Then record
  # the exact build + whether the vulnerable MagicYUV *video* decoder is present.
  # We do NOT fail on its presence: our tools only decode AUDIO. `-vn` alone
  # does not ensure that (stream probing still opens every input stream's
  # decoder); every ffmpeg and ffprobe call passes `-codec_whitelist` with an
  # audio-only decoder list before `-i` (media-kit AUDIO_DECODERS, enforced by
  # scripts/test-ffmpeg-novideo.js), so no video decoder opens on buyer input.
  # scripts/check-ffmpeg-cve.sh reads the recorded status.
  && { command -v ffmpeg >/dev/null || { echo "FATAL: ffmpeg missing from image"; exit 1; }; } \
  && { command -v ffprobe >/dev/null || { echo "FATAL: ffprobe missing from image"; exit 1; }; } \
  # /api/tts encodes opus and aac from speech PCM (media-kit transcodePcm).
  && { ffmpeg -hide_banner -encoders 2>/dev/null | grep -q " libopus " || { echo "FATAL: ffmpeg lacks the libopus encoder"; exit 1; }; } \
  && { ffmpeg -hide_banner -encoders 2>/dev/null | grep -q " aac " || { echo "FATAL: ffmpeg lacks the aac encoder"; exit 1; }; } \
  && ffmpeg -version | head -1 > /app/.ffmpeg-version \
  && (ffmpeg -hide_banner -decoders 2>/dev/null | grep -i magicyuv >> /app/.ffmpeg-version || echo "magicyuv-decoder: absent" >> /app/.ffmpeg-version)

# Container hardening (audit R-04/R-05 blast-radius reduction — the achievable
# subset). Strip the setuid/setgid bit from every binary in the image so a
# post-compromise attacker inside the container has NO local privilege-escalation
# helper (su, mount, chsh, Chromium's SUID sandbox, …). Safe for our runtime:
# the server already runs non-root; gosu drops privileges via syscalls as root,
# not via a setuid bit; and Chromium runs with --no-sandbox so the SUID sandbox
# helper is unused. `-xdev` keeps the sweep on the image filesystem.
#
# NOTE: seccomp, capability-drop, a read-only root filesystem, and network
# egress firewalling are the REST of the container-hardening story — Railway's
# platform does not expose Docker security-opt / egress controls, so they are
# NOT settable from this repo. Closing them needs the secretless worker services
# in the Security-Model wiki page (worker isolation) or a platform that supports them.
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

# OCR language data for every language image-ocr accepts, installed at build
# time so the server never downloads a model at request time. The script pins
# one package version and checks each file's SHA-256 before writing it, so the
# layer is reproducible and a changed upstream file fails the build. Its own
# layer, ahead of src/, so a source edit does not refetch it.
COPY scripts/fetch-tessdata.js ./scripts/
RUN node scripts/fetch-tessdata.js /app/tessdata

COPY src ./src
# The hosted MCP connector reports this package version in serverInfo
# (src/mcp-http.js reads it at import).
COPY mcp/package.json ./mcp/package.json
# The decide service (a separate Railway service started with
# `node services/decide/server.js`) ships in the same image.
COPY services ./services
# start.js is the shared-image dispatcher; worker/ is the secretless browser+media
# worker it boots when WORKER_MODE=true. The hosted worker service builds its own
# image from Dockerfile.worker; WORKER_MODE / DECIDE_MODE let a self-hoster run
# every service from this one image. Neither set → the main API server.
COPY start.js ./
COPY worker ./worker
# Only the two scripts the SERVER actually uses at runtime, never the whole
# directory. `COPY scripts ./scripts` shipped ~90 test files into the production
# image and, worse, put a cache-busting layer in front of everything below it:
# a test-only edit is the most common change in this repo, and each one
# invalidated this layer and every layer after it. Measured 2026-08-25: a deploy
# whose only change was one comment in src/ took 391s from creation to serving.
#
# Both entries are load-bearing and verified, not guessed:
#   demo-payment.js       served at /demo.js (src/server.js readFileSync)
#   revenue-scan-solana.js imported by src/revenue-live.js and revenue-ledger.js
# Adding a runtime dependency on another script means adding it HERE too, and
# scripts/test-image-runtime-scripts.js fails the build if one is missing.
COPY scripts/demo-payment.js scripts/revenue-scan-solana.js ./scripts/
# The operator scripts a runbook runs inside the production container (each
# says so in its header: "Runs in the production image"), so an operator shell
# on the service runs them in place, as the node user, against the service's
# own variables: `gosu node node scripts/card-reversal-backfill.js`. Each
# imports only src/ (copied above) and production dependencies; a marked
# script left out, an unmarked one copied, or an import the image lacks fails
# scripts/test-image-runtime-scripts.js. Small files in a late layer: a
# change to one rebuilds only the layers after it.
COPY scripts/card-reversal-backfill.js scripts/erase-subject.js ./scripts/
# wiki/ is the source of truth for /docs (server-rendered) and is CI-synced
# to the GitHub wiki. Must be in the image or /docs is empty.
COPY wiki ./wiki
# assets/fonts is embedded into the brand images at boot — a missing file is
# a boot crash, not a degraded render.
COPY assets ./assets

# The image carries its license text and says what it is (OCI annotations).
LABEL org.opencontainers.image.title="agent402" \
      org.opencontainers.image.vendor="Havok Holdings LLC" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt ./

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# A402-01: run the server as the unprivileged `node` user, NOT root. A renderer
# or media-parser compromise then lands as UID 1000 — unable to touch root-owned
# files or escalate — instead of as root in the container.
#
# We do NOT use a Dockerfile `USER node`, on purpose: a persistent volume
# mounted at /data arrives owned by root:root at RUNTIME, and without a state
# database it holds the memory/stats SQLite. A `USER node` container could not
# write it and the memory boot-fail-loud would fire. Instead
# docker-entrypoint.sh runs as root JUST long enough to chown /data to node
# when a volume is there (the hosted service has none, so it skips that), then
# execs the server via gosu so the process itself is non-root. `exec` keeps node as PID 1 so it receives SIGTERM
# for the graceful drain.
#
# NOTE (--no-sandbox stays): src/tools/render.js still launches Chromium with
# --no-sandbox because this container has no user-namespace / seccomp profile
# for Chromium's own sandbox. Removing it REQUIRES enabling that at the platform
# level first (see the Security-Model wiki page) — dropping it here blindly
# 503s every browser tool. Non-root already removes the "escape == root" impact.
#
# NOTE (isolation): with RENDER_WORKER_URL + RENDER_WORKER_TOKEN set, the
# browser and media handlers run in the separate secretless worker service
# (worker/, Dockerfile.worker; src/worker-client.js), and RENDER_WORKER_REQUIRED
# makes boot fail without it. Unset, they run in this container (self-host default).
ENTRYPOINT ["docker-entrypoint.sh"]
EXPOSE 3000
# start.js dispatches: WORKER_MODE=true → the secretless worker, DECIDE_MODE=true
# → the decide service, else the API.
# Still `node <script>` so the gosu entrypoint keeps dropping to the node user.
# V8 young generation 16 MB -> 64 MB per semi-space. Boot parses a ~50 MB JSON
# cache into ~2,900 seller objects and the first-import CPU profile (2026-08-25)
# put 4.3 s of the boot stall in the garbage collector: with the default nursery
# that allocation burst is hundreds of scavenges. A bigger nursery is a few tens
# of MB of RSS for a shorter, quieter boot; it is a launch flag, not a Railway
# variable, so it cannot trigger the variable-write redeploy race.
# Old generation ceiling 6 GB (V8's default here is 4 GB). The server's live
# heap is 2.2-3.0 GB, and near its ceiling V8 sets the next collection's
# trigger only halfway between the live size and the ceiling: under 1 GB of
# room, so the index passes that build a new copy of their rows before
# swapping it in (hourly discovery, the half-hourly MPP crawl) ran back-to-back
# full collections, each marking a multi-gigabyte heap on this thread. That was
# the run of 1.0-1.5 s event-loop stalls the serving-health check counted at
# :25-:35 and :55-:59 each hour. 6 GB gives about twice the room at a few
# hundred MB more peak heap; the container's memory limit is far above it
# (scripts/test-heap-headroom.js).
#
# The ceiling is a build argument so a small host can lower it without editing
# this file: `docker build --build-arg NODE_OLD_SPACE_MB=1024 .` for a machine
# with 2 GB of memory (keep it under about three quarters of the container's
# memory). It can also be replaced at run time: `docker run -e
# NODE_OPTIONS="--max-old-space-size=1024" ...`. The default is the hosted
# service's figure.
ARG NODE_OLD_SPACE_MB=6144
ENV NODE_OPTIONS="--max-semi-space-size=64 --max-old-space-size=${NODE_OLD_SPACE_MB}"
# glibc gives each thread that calls malloc at once its own arena, sized from
# the host's core count, and freed arena pages are rarely returned to the OS.
# Two arenas keep native allocations (libvips, zlib, the browser bridge) in a
# shared pool that trims back after a burst. The V8 heap is mapped outside
# malloc and is unaffected.
ENV MALLOC_ARENA_MAX=2
CMD ["node", "start.js"]
