#!/usr/bin/env bash
# Runs one command against the ffmpeg the production image ships.
#
#   bash scripts/ci/image-ffmpeg.sh node scripts/test-video-join.js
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
# The base plus ffmpeg is built once per runner (docker's layer cache makes a
# second build instant), then the command runs in it as the runner's own user,
# on the checkout mounted at the same path, with the host network (a suite that
# reads the lane's booted server reaches it as it would outside). GitHub's
# ubuntu runners carry the Docker engine; with no engine the step fails, under
# CI as everywhere, rather than skipping.
set -euo pipefail
[ "$#" -ge 1 ] || { echo "usage: bash scripts/ci/image-ffmpeg.sh <command> [args...]" >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
base="$(awk '/^FROM /{ b = $2 } END { print b }' "$root/Dockerfile")"
case "$base" in
  node:*@sha256:*) ;;
  *) echo "::error::the Dockerfile's runtime base is not a digest-pinned node image (${base:-none})" >&2; exit 1 ;;
esac
command -v docker >/dev/null || { echo "::error::no docker engine: the image-ffmpeg suites cannot run here" >&2; exit 1; }
tag="agent402-image-ffmpeg:$(printf '%s' "$base" | sha256sum 2>/dev/null | cut -c1-12 || printf '%s' "$base" | shasum -a 256 | cut -c1-12)"
if ! docker image inspect "$tag" >/dev/null 2>&1; then
  printf 'FROM %s\nRUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*\n' "$base" \
    | docker build -q -t "$tag" - >/dev/null
fi
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI -e GITHUB_ACTIONS -e UPSTREAM_COSTS_JSON -e UPSTREAM_COSTS_OPTIONAL \
  -v "$root:$root" -w "$root" "$tag" \
  sh -c '. /etc/os-release; echo "image ffmpeg: Debian ${VERSION_CODENAME:-?} ($(cat /etc/debian_version)), $(ffmpeg -version | head -1 | cut -d" " -f1-3), node $(node -v)"; exec "$@"' sh "$@"
