#!/usr/bin/env bash
# Runs one command against the ffmpeg the production image ships.
#
#   bash scripts/ci/image-ffmpeg.sh build                                # its own step, secrets blanked
#   bash scripts/ci/image-ffmpeg.sh run node scripts/test-video-join.js  # the suites, image already built
#
# WHY: the CI runner's apt ffmpeg (Ubuntu's) is not the image's (Debian's, from
# the Dockerfile's pinned runtime base), and the two differ in what they will
# do with the video decoder refused: the video-join example answered 422 in
# production on ffmpeg 5.1 ("dimensions not set") while every CI run passed on
# 6.1. So the media suites also run here, inside the Dockerfile's own runtime
# base with the ffmpeg its apt installs, and on nothing else.
#
# The base is read from the Dockerfile (its last FROM line, the runtime stage,
# digest included) every run; nothing here names an image or a release, so the
# step cannot drift from the image (scripts/test-image-ffmpeg.js holds that).
# The build pulls that digest from Google's Docker Hub mirror, never Docker
# Hub, which answers a runner's anonymous pull "denied" at times; the digest
# is the same image (scripts/lib/ci-images.js).
# TWO MODES, TWO STEPS. `build` installs ffmpeg into the base with apt (an
# install, so it runs in a step of its own with every secret blanked,
# scripts/test-ci-secretless-install.js, and refuses to start while a secret is
# in its environment); nothing from the environment reaches the build (no
# --build-arg, no ENV in its Dockerfile). `run` never builds: with no image it
# fails. It runs the command in the image as the runner's own user, on the
# checkout mounted at the same path, with the host network, and passes the cost
# table by NAME (-e UPSTREAM_COSTS_JSON), so its value is never on a command line
# or in a layer. GitHub's ubuntu runners carry the Docker engine; with no engine
# either mode fails, under CI as everywhere, rather than skipping.
set -euo pipefail
mode="${1:-}"; [ "$#" -ge 1 ] && shift
case "$mode" in
  build) [ "$#" -eq 0 ] || { echo "usage: bash scripts/ci/image-ffmpeg.sh build" >&2; exit 2; } ;;
  run) [ "$#" -ge 1 ] || { echo "usage: bash scripts/ci/image-ffmpeg.sh run <command> [args...]" >&2; exit 2; } ;;
  *) echo "usage: bash scripts/ci/image-ffmpeg.sh build | run <command> [args...]" >&2; exit 2 ;;
esac
root="$(cd "$(dirname "$0")/../.." && pwd)"
base="$(awk '/^FROM /{ b = $2 } END { print b }' "$root/Dockerfile")"
case "$base" in
  node:*@sha256:*) ;;
  *) echo "::error::the Dockerfile's runtime base is not a digest-pinned node image (${base:-none})" >&2; exit 1 ;;
esac
command -v docker >/dev/null || { echo "::error::no docker engine: the image-ffmpeg suites cannot run here" >&2; exit 1; }
tag="agent402-image-ffmpeg:$(printf '%s' "$base" | sha256sum 2>/dev/null | cut -c1-12 || printf '%s' "$base" | shasum -a 256 | cut -c1-12)"
if [ "$mode" = build ]; then
  # An install: no credential may be in this process's environment (names only are printed).
  held="$(env | awk -F= '$2 != "" && $1 ~ /(_KEY|_TOKEN|_SECRET|_JSON)$/ && $1 !~ /^(ACTIONS_|RUNNER_)/ { print $1 }' | sort | tr '\n' ' ')"
  [ -z "$held" ] || { echo "::error::image-ffmpeg build runs an install; blank these in its step: ${held}" >&2; exit 1; }
  printf 'FROM mirror.gcr.io/library/%s\nRUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*\n' "$base" \
    | docker build -q -t "$tag" - >/dev/null
  echo "built ${tag} on the Dockerfile's runtime base"
  exit 0
fi
docker image inspect "$tag" >/dev/null 2>&1 || { echo "::error::${tag} is not built: run 'bash scripts/ci/image-ffmpeg.sh build' in its own secretless step first" >&2; exit 1; }
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI -e GITHUB_ACTIONS -e UPSTREAM_COSTS_JSON -e UPSTREAM_COSTS_OPTIONAL \
  -v "$root:$root" -w "$root" "$tag" \
  sh -c '. /etc/os-release; echo "image ffmpeg: Debian ${VERSION_CODENAME:-?} ($(cat /etc/debian_version)), $(ffmpeg -version | head -1 | cut -d" " -f1-3), node $(node -v)"; exec "$@"' sh "$@"
