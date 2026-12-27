#!/usr/bin/env bash
# Bounded apt install for CI runners: ci-apt-install.sh <package>...
# or ci-apt-install.sh --playwright-chromium (Playwright's Chromium with its
# system deps, whose `--with-deps` runs apt-get against the same mirrors),
# or ci-apt-install.sh --playwright-webkit-firefox (the two other engines the
# cross-browser journeys drive, scripts/test-cross-browser.js; WebKit's system
# libraries are not on the runner image, so this runs on a cache hit too: the
# browsers already present are not downloaded again, the libraries are installed).
# The runner's first mirror (azure.archive.ubuntu.com) can stall with no
# output until the job's own timeout. Each attempt is bounded, apt fails over
# on an idle transfer, a lost attempt drops that mirror, and a mirror set that
# is dead for three attempts fails loudly.
set -u
# CI_APT_ETC moves the apt configuration root (scripts/test-ci-apt-sources.js
# runs the helper against a temp tree with stub commands); CI leaves it unset.
ETC=${CI_APT_ETC:-/etc/apt}
[ "$#" -gt 0 ] || { echo "usage: ci-apt-install.sh <package>... | --playwright-chromium | --playwright-webkit-firefox"; exit 2; }
PLAYWRIGHT=0
if [ "$1" = "--playwright-chromium" ]; then
  [ "$#" -eq 1 ] || { echo "--playwright-chromium takes no packages"; exit 2; }
  PLAYWRIGHT=1
elif [ "$1" = "--playwright-webkit-firefox" ]; then
  [ "$#" -eq 1 ] || { echo "--playwright-webkit-firefox takes no packages"; exit 2; }
  PLAYWRIGHT=2
fi
attempt() {
  if [ "$PLAYWRIGHT" = 1 ]; then
    timeout 170 npx playwright install --with-deps chromium
  elif [ "$PLAYWRIGHT" = 2 ]; then
    # Two browsers and WebKit's libraries (a longer apt list than Chromium's fonts): a longer bound.
    timeout 240 npx playwright install --with-deps webkit firefox
  else
    sudo timeout 170 apt-get update -q >"$LOG" 2>&1 || return 1
    if ! have_candidates "$@"; then
      add_archive_sources "$@"
      sudo timeout 170 apt-get update -q >>"$LOG" 2>&1 || return 1
    fi
    sudo timeout 170 apt-get install -y -q "$@" >>"$LOG" 2>&1
  fi
}
# True when apt knows an installable version of every named package.
have_candidates() {
  for p in "$@"; do
    apt-cache policy "$p" 2>/dev/null | grep -Eq 'Candidate: [^(]' || return 1
  done
}
# An image whose apt sources name no Ubuntu archive (seen 2026-11-16: the
# update read only packages.microsoft.com, then "Unable to locate package
# ffmpeg" three times) gets the archive's main and universe components for
# this job, then a fresh update. Nothing is added when the packages resolve.
add_archive_sources() {
  [ -f "$ETC/sources.list.d/ci-ubuntu-archive.sources" ] && return 0
  codename=$(. /etc/os-release 2>/dev/null; echo "${VERSION_CODENAME:-noble}")
  echo "apt sees no installable $* candidate; adding the Ubuntu archive ($codename main universe) and updating again"
  printf 'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\nSuites: %s %s-updates %s-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' \
    "$codename" "$codename" "$codename" | sudo tee "$ETC/sources.list.d/ci-ubuntu-archive.sources" >/dev/null
}
# apt's own output goes to a log that is printed (last lines, with the time
# taken) when an attempt fails, so a failed install names its cause.
LOG=$(mktemp)
printf 'Acquire::http::Timeout "20";\nAcquire::https::Timeout "20";\nAcquire::Retries "2";\n' \
  | sudo tee "$ETC/apt.conf.d/99-ci-mirror-timeouts" >/dev/null
set_mirrors() {  # $1 = with-azure | no-azure
  [ -f "$ETC/apt-mirrors.txt" ] || return 0
  {
    printf 'https://archive.ubuntu.com/ubuntu/\tpriority:1\n'
    [ "$1" = "with-azure" ] && printf 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:2\n'
    printf 'https://security.ubuntu.com/ubuntu/\tpriority:3\n'
  } | sudo tee "$ETC/apt-mirrors.txt" >/dev/null
}
set_mirrors with-azure
# When the runner's resolver cannot find the Ubuntu archive hosts (seen
# 2026-11-11: "Temporary failure resolving 'archive.ubuntu.com'" while other
# hosts resolved), look them up through public resolvers and pin the answer
# in /etc/hosts for this job only. Nothing is pinned when the runner resolves.
pin_ubuntu_hosts() {
  for h in archive.ubuntu.com security.ubuntu.com; do
    getent hosts "$h" >/dev/null 2>&1 && continue
    ip=""
    for r in 1.1.1.1 8.8.8.8; do
      ip=$(dig +short +time=3 +tries=1 @"$r" "$h" A 2>/dev/null | grep -E '^[0-9.]+$' | head -1)
      [ -n "$ip" ] && break
    done
    if [ -n "$ip" ]; then
      echo "runner resolver cannot find $h; pinning $h to $ip (public resolver) for this job"
      echo "$ip $h" | sudo tee -a /etc/hosts >/dev/null
    else
      echo "runner resolver cannot find $h, and the public resolvers gave no answer"
    fi
  done
}
pin_ubuntu_hosts
for i in 1 2 3; do
  t0=$(date +%s)
  if attempt "$@"; then
    exit 0
  fi
  echo "apt install attempt $i failed or stalled after $(( $(date +%s) - t0 )) s - retrying without the azure mirror; apt's last lines:"
  tail -n 25 "$LOG" 2>/dev/null | sed 's/^/  | /'
  [ -f "$ETC/apt-mirrors.txt" ] && sed 's/^/  mirror: /' "$ETC/apt-mirrors.txt"
  # A stalled apt-get may outlive the killed parent (sudo can detach it from
  # the group); clear it so the retry is not blocked on its lock.
  sudo pkill -TERM -f 'apt-get' 2>/dev/null || true
  # A killed install can leave dpkg half-configured ("dpkg was interrupted"),
  # which fails every later attempt the same way: finish it before retrying.
  sleep 2
  sudo timeout 120 dpkg --configure -a >>"$LOG" 2>&1 || true
  set_mirrors no-azure
  pin_ubuntu_hosts
  sleep 10
done
echo "apt install of $* failed 3x - the runner's apt mirror is likely down"
exit 1
