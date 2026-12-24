#!/usr/bin/env node
// merge-on-green.sh runs only from a checkout of the tree it merges, and only
// on a push-event run of the PR's head SHA (2026-12-08: it was run as
// `bash <(git show ...)`, whose $0 is /dev/fd/N, and its helper lookup broke;
// and a PR from another branch waited 25 minutes for a push run that never
// starts, because deploy.yml runs push CI only on the dev branch and main).
//   - It resolves its own directory, and stops with a clear message, merging
//     nothing, when scripts/lib is not beside it.
//   - It refuses unless the checkout is at the PR's tested head SHA (a fork's
//     or a bot's PR: at main's head, since their code is never run here).
//   - With no push-event run for our own PR's head SHA it refuses at once with
//     "push <sha> to claude/sweet-brown-i99jl3 to test it", unless that branch's
//     head is the SHA (a push seconds ago), when it reads again for a minute.
// Offline: the real script runs in a temp tree against stubbed gh, git, curl
// and sleep (no network, no GitHub).
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, copyFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewsComment } from "./lib/reviews-block-fixture.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SHA = "a".repeat(40), OTHER = "b".repeat(40), MERGE = "c".repeat(40), MAIN = "d".repeat(40);
const DEV = "claude/sweet-brown-i99jl3";
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

// gh: STUB_RUNS is the answers to successive `run list` reads of the PR's run
// (comma list, "-" for none; the last repeats); STUB_CI_HEAD and STUB_MAIN_HEAD
// are the dev branch's and main's heads on GitHub.
const GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), D = process.env.STUB_DIR, a = process.argv.slice(2), j = a.join(" ");
const out = (s) => { fs.writeSync(1, String(s) + "\\n"); process.exit(0); };
fs.appendFileSync(path.join(D, "calls"), j + "\\n");
if (a[0] === "pr" && a[1] === "view") {
  if (j.includes("headRefOid")) out(process.env.STUB_SHA);
  if (j.includes("isCrossRepository")) out(process.env.STUB_FORK || "false");
  if (j.includes("headRefName")) out(process.env.STUB_HEAD_REF || "${DEV}");
  if (j.includes("author")) out(process.env.STUB_BOT || "false");
  if (j.includes("statusCheckRollup")) out("CodeQL=SUCCESS");
  if (j.includes("mergeCommit")) out(fs.existsSync(path.join(D, "merged")) ? process.env.STUB_MERGE : "");
}
if (a[0] === "pr" && a[1] === "ready") out("");
if (a[0] === "pr" && a[1] === "merge") { fs.writeFileSync(path.join(D, "merged"), j); out("merged"); }
if (a[0] === "run" && a[1] === "list") {
  if (j.includes("--branch main")) out("222");
  const nf = path.join(D, "run-reads"), n = (fs.existsSync(nf) ? Number(fs.readFileSync(nf, "utf8")) : 0) + 1;
  fs.writeFileSync(nf, String(n));
  const seq = String(process.env.STUB_RUNS || "111").split(","), v = seq[Math.min(n, seq.length) - 1];
  out(v === "-" ? "" : v);
}
if (a[0] === "run" && a[1] === "watch") process.exit(0);
if (a[0] === "run" && a[1] === "view") out("test-unit=success");
if (a[0] === "api" && a[1].endsWith("/rules/branches/main")) out("CodeQL");
if (a[0] === "api" && a[1].endsWith("/git/ref/heads/${DEV}")) out(process.env.STUB_CI_HEAD || "");
if (a[0] === "api" && a[1].endsWith("/git/ref/heads/main")) out(process.env.STUB_MAIN_HEAD || "");
if (a[0] === "api" && /\\/pulls\\/\\d+\\/reviews\\?per_page=100$/.test(a[1])) out("[]");
if (a[0] === "api" && /\\/issues\\/\\d+\\/comments\\?per_page=100$/.test(a[1])) out(${JSON.stringify(JSON.stringify([reviewsComment(SHA)]))});
process.stderr.write("stub gh: unexpected " + j + "\\n"); process.exit(2);
`;
const GIT = `#!/bin/sh
if [ "$1 $2 $3 $4" = "rev-parse --verify --quiet HEAD" ]; then echo "$STUB_LOCAL_HEAD"; exit 0; fi
if [ "$1 $2 $3" = "rev-parse --abbrev-ref HEAD" ]; then echo HEAD; exit 0; fi
exec "${REAL_GIT}" "$@"
`;
const CURL = `#!/bin/sh
case "$*" in *gateway-status*) echo '{"ledgerDeadLetter":{"status":"ok"}}' ;; *health*) echo '{"build":"${MERGE.slice(0, 7)}"}' ;; esac
`;
const SLEEP = `#!/bin/sh
echo x >> "$STUB_DIR/sleeps"
`;

/** Runs the real script in a temp tree. `how`: "path" (bash scripts/merge-on-green.sh), "subdir" (from scripts/), "procsub" (bash <(cat ...)), "nolib" (no scripts/lib). */
function mog({ how = "path", env = {}, args = ["77", "--no-snare"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "a402-mogc-")), bin = join(root, "bin"), stubs = join(root, "stub"), cwd = join(root, "repo");
  for (const d of [bin, stubs, join(cwd, "scripts")]) mkdirSync(d, { recursive: true });
  copyFileSync(fileURLToPath(new URL("./merge-on-green.sh", import.meta.url)), join(cwd, "scripts", "merge-on-green.sh"));
  if (how !== "nolib") {
    mkdirSync(join(cwd, "scripts", "lib"));
    for (const lib of ["snare-verdict.js", "required-reviews.js", "outside-review-summary.js"]) copyFileSync(fileURLToPath(new URL(`./lib/${lib}`, import.meta.url)), join(cwd, "scripts", "lib", lib));
  }
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(cwd, "scripts", "sync-dev-branch.sh"), "echo dev-sync-stub\n");
  for (const [n, body] of [["gh", GH], ["git", GIT], ["curl", CURL], ["sleep", SLEEP]]) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  const cmd = how === "procsub" ? ["-c", `bash <(cat "${join(cwd, "scripts", "merge-on-green.sh")}") ${args.join(" ")}`]
    : how === "subdir" ? ["merge-on-green.sh", ...args] : ["scripts/merge-on-green.sh", ...args];
  const r = spawnSync("bash", cmd, { cwd: how === "subdir" ? join(cwd, "scripts") : how === "procsub" ? root : cwd, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: stubs, STUB_SHA: SHA, STUB_MERGE: MERGE, STUB_LOCAL_HEAD: SHA, STUB_CI_HEAD: SHA, STUB_MAIN_HEAD: MAIN, GATE_WORKFLOW: "Deploy", TARGET_URL: "http://stub.invalid", ...env } });
  const read = (n) => (existsSync(join(stubs, n)) ? readFileSync(join(stubs, n), "utf8") : "");
  const res = { code: r.status, out: `${r.stdout}${r.stderr}`, merged: existsSync(join(stubs, "merged")), calls: read("calls").trim().split("\n").filter(Boolean), sleeps: read("sleeps").trim().split("\n").filter(Boolean).length, runReads: Number(read("run-reads") || 0) };
  rmSync(root, { recursive: true, force: true });
  return res;
}

// ---- where it runs ----
{
  let r = mog();
  ok(r.code === 0 && r.merged && /checkout .* is at the PR's tested head a{40}/.test(r.out), `control: run as scripts/merge-on-green.sh from a checkout at the head, it merges (exit ${r.code})`);
  r = mog({ how: "subdir" });
  ok(r.code === 0 && r.merged, `control: run from inside scripts/, it finds its helpers and merges (exit ${r.code})`);
  r = mog({ how: "procsub" });
  ok(r.code === 2 && !r.merged && r.calls.length === 0 && /cannot find scripts\/lib beside this script \(run as '\/dev\/fd\/\d+'\)/.test(r.out) && /git checkout --detach <head sha> && bash scripts\/merge-on-green\.sh <pr>/.test(r.out), `run as bash <(...), $0 is /dev/fd/N: it stops before any read, says why and where to run it (exit ${r.code})`);
  r = mog({ how: "nolib" });
  ok(r.code === 2 && !r.merged && r.calls.length === 0 && /cannot find scripts\/lib/.test(r.out), `a copy with no scripts/lib beside it stops before any read (exit ${r.code})`);
  r = mog({ env: { STUB_LOCAL_HEAD: OTHER } });
  ok(r.code === 1 && !r.merged && new RegExp(`is at ${OTHER}, not the PR's tested head ${SHA}`).test(r.out) && new RegExp(`git checkout --detach ${SHA} && bash scripts/merge-on-green\\.sh 77`).test(r.out) && !r.calls.some((c) => c.startsWith("pr merge")), `a checkout at another commit refuses and names the head to check out (exit ${r.code})`);
  r = mog({ env: { STUB_LOCAL_HEAD: "" } });
  ok(r.code === 1 && !r.merged && /is at no commit/.test(r.out), "a directory that is no checkout refuses");
}

// ---- the push run ----
{
  let r = mog({ env: { STUB_RUNS: "-", STUB_CI_HEAD: OTHER, STUB_HEAD_REF: "b273-wfix" } });
  ok(r.code === 1 && !r.merged && r.sleeps === 0 && r.runReads === 1 && r.out.includes(`push ${SHA} to ${DEV} to test it`), `our own PR from another branch with no push run refuses at once, naming the push (exit ${r.code}, ${r.sleeps} waits, ${r.runReads} read)`);
  ok(r.calls.some((c) => c.includes(`--branch ${DEV} --event push --commit ${SHA}`)), "its run is looked up as a push run on the dev branch, not a pull_request run on its own branch");
  r = mog({ env: { STUB_RUNS: "-", STUB_CI_HEAD: OTHER } });
  ok(r.code === 1 && !r.merged && r.sleeps === 0 && /push a{40} to claude\/sweet-brown-i99jl3 to test it/.test(r.out), "a dev-branch PR whose head has no push run, the branch having moved on, refuses at once");
  r = mog({ env: { STUB_RUNS: "-,-,111", STUB_CI_HEAD: SHA } });
  ok(r.code === 0 && r.merged && r.sleeps === 2, `a push seconds ago (the dev branch is at the head): the run is read again and found (exit ${r.code}, ${r.sleeps} waits)`);
  r = mog({ env: { STUB_RUNS: "-", STUB_CI_HEAD: SHA } });
  ok(r.code === 1 && !r.merged && r.sleeps === 6 && /to test it/.test(r.out), `the dev branch at the head but no run within a minute refuses (${r.sleeps} waits)`);
  r = mog({ env: { STUB_RUNS: "-", STUB_CI_HEAD: "" } });
  ok(r.code === 1 && !r.merged && r.sleeps === 0, "an unreadable dev branch head refuses at once, never waits");
  r = mog({ env: { STUB_HEAD_REF: "b273-wfix" } });
  ok(r.code === 0 && r.merged, "control: our own PR from another branch whose head was pushed to the dev branch (a push run exists) merges");
}

// ---- a fork's or a bot's PR: its pull_request run, run from main's head ----
{
  let r = mog({ env: { STUB_FORK: "true", STUB_HEAD_REF: "feat/x", STUB_LOCAL_HEAD: MAIN } });
  ok(r.code === 0 && r.merged && r.calls.some((c) => c.includes("--branch feat/x --event pull_request")), `a fork's PR gates on its pull_request run and merges from main's head (exit ${r.code})`);
  r = mog({ env: { STUB_FORK: "true", STUB_HEAD_REF: "feat/x", STUB_LOCAL_HEAD: SHA } });
  ok(r.code === 1 && !r.merged && /not main's head .* d{40}/.test(r.out), "a fork's PR run from a checkout of its own head refuses (its code is never run here)");
  r = mog({ env: { STUB_BOT: "true", STUB_HEAD_REF: "dependabot/npm_and_yarn/x-1.0.0", STUB_LOCAL_HEAD: MAIN, STUB_RUNS: "-,-,333" } });
  ok(r.code === 0 && r.merged && r.calls.some((c) => c.includes("--event pull_request")) && r.sleeps === 2, `a bot's PR keeps the pull_request path and its wait for the run (exit ${r.code}, ${r.sleeps} waits)`);
  r = mog({ env: { STUB_FORK: "true", STUB_HEAD_REF: "feat/x", STUB_LOCAL_HEAD: MAIN, STUB_MAIN_HEAD: "" } });
  ok(r.code === 1 && !r.merged && /could not read main's head/.test(r.out), "an unreadable main head refuses a fork's PR");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
