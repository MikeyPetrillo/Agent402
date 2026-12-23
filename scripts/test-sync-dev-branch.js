// scripts/sync-dev-branch.sh moves the dev branch to main only when nothing on
// it would be lost. Offline: every case builds a throwaway bare "origin" and a
// clone in the OS temp dir and runs the real script against it.
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, copyFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewsComment } from "./lib/reviews-block-fixture.js";

const SCRIPT = fileURLToPath(new URL("./sync-dev-branch.sh", import.meta.url));
const DEV = "dev";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

function repo() {
  const root = mkdtempSync(join(tmpdir(), "a402-devsync-"));
  const bare = join(root, "origin.git"), work = join(root, "work");
  const g = (...a) => execFileSync("git", a, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["clone", "-q", bare, work], { stdio: "ignore" });
  g("config", "user.email", "t@example.test"); g("config", "user.name", "t"); g("config", "commit.gpgsign", "false");
  const commit = (file, text, msg) => { writeFileSync(join(work, file), text); g("add", file); g("commit", "-q", "-m", msg); return g("rev-parse", "HEAD"); };
  const rm = (file, msg) => { g("rm", "-q", file); g("commit", "-q", "-m", msg); return g("rev-parse", "HEAD"); };
  commit("a.txt", "base\n", "base");
  g("push", "-q", "origin", "main");
  g("checkout", "-q", "-b", DEV);
  const run = (env = {}) => {
    try {
      return execFileSync("bash", [SCRIPT, DEV, "origin"], { cwd: work, encoding: "utf8", env: { ...process.env, DEV_SYNC_OPEN_PRS: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (e) { return `EXIT ${e.status}: ${e.stdout}${e.stderr}`; }
  };
  const remote = (b) => execFileSync("git", ["rev-parse", b], { cwd: bare, encoding: "utf8" }).trim();
  return { root, g, commit, rm, run, remote };
}

// 1. dev is an ancestor of main (a PR from dev merged): fast-forward, no force.
{
  const r = repo();
  r.commit("b.txt", "1\n", "dev work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.g("merge", "-q", "--no-ff", "-m", "merge", DEV); r.g("push", "-q", "origin", "main");
  const out = r.run();
  ok(/fast-forwarded/.test(out) && r.remote(DEV) === r.remote("main"), `dev behind main only: fast-forwarded (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 2. dev's commit reached main as a cherry-pick (another branch shipped it): moved.
{
  const r = repo();
  const c = r.commit("b.txt", "1\n", "dev work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m.txt", "main\n", "main moves on"); r.g("cherry-pick", c); r.g("push", "-q", "origin", "main");
  const out = r.run();
  ok(/moved from/.test(out) && r.remote(DEV) === r.remote("main"), `every dev commit patch-equivalent on main: moved (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 3. the 2026-10-04 shape: a file added, edited, then removed on dev (no copy
//    on main, net zero) beside a cherry-picked commit: moved.
{
  const r = repo();
  r.commit("skill.md", "v1\n", "add skill"); r.commit("skill.md", "v2\n", "edit skill"); r.rm("skill.md", "remove skill");
  const c = r.commit("b.txt", "1\n", "real work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.g("cherry-pick", c); r.g("push", "-q", "origin", "main");
  const out = r.run();
  ok(/moved from/.test(out) && r.remote(DEV) === r.remote("main"), `add-then-remove work has no net change: moved (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 4. dev carries work main lacks: left exactly where it was.
{
  const r = repo();
  r.commit("b.txt", "unique\n", "unshipped work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m.txt", "main\n", "main moves on"); r.g("push", "-q", "origin", "main");
  const before = r.remote(DEV);
  const out = r.run();
  ok(/left as is/.test(out) && /b\.txt/.test(out) && r.remote(DEV) === before, `unique work on dev: left, and the file is named (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 5. an open PR from dev: left, whatever its content.
{
  const r = repo();
  const c = r.commit("b.txt", "1\n", "dev work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m.txt", "main\n", "main moves on"); r.g("cherry-pick", c); r.g("push", "-q", "origin", "main");
  const before = r.remote(DEV);
  const out = r.run({ DEV_SYNC_OPEN_PRS: "1" });
  ok(/open PR/.test(out) && r.remote(DEV) === before, `open PR from dev: left (${out})`);
  const out2 = r.run({ DEV_SYNC_OPEN_PRS: "unknown" });
  ok(/open PR/.test(out2) && r.remote(DEV) === before, `an unreadable PR check counts as open: left (${out2})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 6. a merge on dev that adds content of its own (an evil merge): every plain
//    commit reached main, so only the merge check can keep this branch. Left.
{
  const r = repo();
  const c = r.commit("b.txt", "1\n", "dev work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m.txt", "main\n", "main moves on"); r.g("push", "-q", "origin", "main");
  r.g("checkout", "-q", DEV); r.g("merge", "-q", "--no-commit", "main");
  writeFileSync(join(r.root, "work", "c.txt"), "written inside the merge\n");
  r.g("add", "c.txt"); r.g("commit", "-q", "-m", "merge main into dev"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.g("cherry-pick", c); r.g("push", "-q", "origin", "main");
  const before = r.remote(DEV);
  const out = r.run();
  ok(/content of its own/.test(out) && r.remote(DEV) === before, `a merge carrying content of its own: left (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 7. dry run reports the move and pushes nothing.
{
  const r = repo();
  const c = r.commit("b.txt", "1\n", "dev work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m.txt", "main\n", "main moves on"); r.g("cherry-pick", c); r.g("push", "-q", "origin", "main");
  const before = r.remote(DEV);
  const out = r.run({ DEV_SYNC_DRY_RUN: "1" });
  ok(/dry run/.test(out) && r.remote(DEV) === before, `dry run: decision printed, nothing pushed (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// 8. the 2026-10-04 shape exactly. An old dev commit O reached main as a copy,
//    and main was merged back into dev, so O's copy is shared history and git
//    cherry calls O unique. A newer dev commit N, touching the SAME file, then
//    reached main through a side branch. The fallback sees O's file changed
//    since the merge base (by N) and refuses; only the merge-tree check sees
//    that merging dev would change nothing. Moved.
{
  const r = repo();
  const o = r.commit("f.txt", "old\n", "old dev work"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m0.txt", "first\n", "main moves first"); r.g("cherry-pick", o); r.g("push", "-q", "origin", "main");
  r.g("checkout", "-q", DEV); r.g("merge", "-q", "--no-edit", "main");
  const n = r.commit("f.txt", "new\n", "new dev work on the same file"); r.g("push", "-q", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m1.txt", "second\n", "main moves again");
  r.g("checkout", "-q", "-b", "side"); r.g("cherry-pick", n);
  r.g("checkout", "-q", "main"); r.g("merge", "-q", "--no-ff", "-m", "merge side", "side"); r.g("push", "-q", "origin", "main");
  const cherryPlus = r.g("cherry", "origin/main", `origin/${DEV}`).split("\n").filter((l) => l.startsWith("+")).length;
  const out = r.run();
  ok(cherryPlus > 0, `control: git cherry calls the old dev commit unique (${cherryPlus})`);
  ok(/change nothing/.test(out) && r.remote(DEV) === r.remote("main"), `merging dev would change nothing: moved (${out})`);
  rmSync(r.root, { recursive: true, force: true });
}

// merge-on-green.sh syncs the dev branch only when it ends (an EXIT trap set after the
// merge), never before main's run is watched: the sync push starts a full dev test run
// that would take the runner slots main's deploy job needs.
{
  const mog = readFileSync(fileURLToPath(new URL("./merge-on-green.sh", import.meta.url)), "utf8")
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const merge = mog.indexOf("gh pr merge"), trapAt = mog.search(/trap '[^']*sync-dev-branch\.sh[^']*' EXIT/), watch = mog.indexOf("gh run watch \"$MAIN\"");
  const direct = mog.split("\n").filter((l) => /sync-dev-branch\.sh/.test(l) && !/^\s*trap /.test(l));
  ok(merge > -1 && trapAt > merge && watch > trapAt && direct.length === 0, "merge-on-green runs the dev sync from an EXIT trap set after the merge, with no direct call before main's run is watched");
}

// merge-on-green.sh, after CI is green: the reviews gate (any review of the
// head SHA requesting changes refuses, whoever wrote it), and the outside
// review's wait, which runs only on request (--outside-review). Run end to end
// against stubbed gh, curl and sleep (no network, no GitHub): the script is
// copied into a temp dir whose scripts/ holds only a stub dev sync and the
// Snare verdict, so nothing else it reads exists there. The outside reviewer's
// login and comment markers are configuration; these cases use placeholders.
{
  const SHA = "a".repeat(40), OLD = "b".repeat(40), MERGE = "c".repeat(40), PR = "77", BOT = "review-app[bot]";
  const SUMMARY_MARKER = "<!-- outside-review:summary -->", BILLING_MARKER = "<!-- outside-review:could-not-run -->";
  const GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), D = process.env.STUB_DIR, a = process.argv.slice(2), j = a.join(" ");
const out = (s) => { const b = Buffer.from(String(s) + "\\n"); for (let o = 0; o < b.length;) { try { o += fs.writeSync(1, b, o); } catch (e) { if (e.code !== "EAGAIN") throw e; } } process.exit(0); };
const file = (n) => { const p = path.join(D, n); return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "[]"; };
const count = (n) => { const p = path.join(D, n), k = (fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0) + 1; fs.writeFileSync(p, String(k)); return k; };
fs.appendFileSync(path.join(D, "calls"), j + "\\n");
// A draft PR (stub file "draft") gets no outside review or summary until it is marked ready.
const draft = fs.existsSync(path.join(D, "draft"));
if (a[0] === "pr" && a[1] === "view") {
  if (j.includes("headRefOid")) out(process.env.STUB_SHA);
  if (j.includes("isCrossRepository")) out("false");
  if (j.includes("headRefName")) out("dev");
  if (j.includes("author")) out("false");
  if (j.includes("statusCheckRollup")) out("CodeQL=SUCCESS");
  if (j.includes("mergeCommit")) out(fs.existsSync(path.join(D, "merged")) ? process.env.STUB_MERGE : "");
}
if (a[0] === "pr" && a[1] === "ready") { fs.rmSync(path.join(D, "draft"), { force: true }); out(""); }
if (a[0] === "pr" && a[1] === "merge") { fs.writeFileSync(path.join(D, "merged"), j); out("merged"); }
if (a[0] === "run" && a[1] === "list") out(j.includes("--branch main") ? "222" : "111");
if (a[0] === "run" && a[1] === "watch") process.exit(0);
if (a[0] === "run" && a[1] === "view") out("test-unit=success");
if (a[0] === "api" && a[1].endsWith("/rules/branches/main")) out("CodeQL");
// The reviews gate's read (every reviewer): pr-reviews.json, or pr-reviews.N.json on the Nth read.
if (a[0] === "api" && /\\/pulls\\/\\d+\\/reviews\\?per_page=100$/.test(a[1])) {
  const n = count("pr-review-reads");
  if (fs.existsSync(path.join(D, "pr-reviews.fail"))) { process.stdout.write("[]\\n"); process.exit(1); }
  const seq = path.join(D, "pr-reviews." + n + ".json"); out(fs.existsSync(seq) ? fs.readFileSync(seq, "utf8") : file("pr-reviews.json"));
}
// The outside review's read of the same list.
if (a[0] === "api" && /\\/pulls\\/\\d+\\/reviews$/.test(a[1])) {
  const n = count("polls");
  if (draft) out("[]");
  // A failed read: gh may have printed a first page before it failed.
  if (fs.existsSync(path.join(D, "reviews." + n + ".fail")) || fs.existsSync(path.join(D, "reviews.fail"))) { process.stdout.write("[]\\n"); process.exit(1); }
  const seq = path.join(D, "reviews." + n + ".json"); out(fs.existsSync(seq) ? fs.readFileSync(seq, "utf8") : file("reviews.json"));
}
if (a[0] === "api" && /\\/pulls\\/\\d+\\/comments$/.test(a[1])) out(draft ? "[]" : file("review-comments.json"));
if (a[0] === "api" && /\\/issues\\/\\d+\\/comments(?:\\?per_page=100)?$/.test(a[1])) {
  if (draft) out("[]");
  const n = file("polls") === "[]" ? 0 : Number(file("polls")); const seq = path.join(D, "issue-comments." + n + ".json");
  out(fs.existsSync(seq) ? fs.readFileSync(seq, "utf8") : file("issue-comments.json"));
}
if (a[0] === "api" && /\\/commits\\/[0-9a-f]{40}$/.test(a[1])) out(process.env.STUB_HEAD_DATE || "2026-11-12T10:00:00Z");
process.stderr.write("stub gh: unexpected " + j + "\\n"); process.exit(2);
`;
  const GIT = (realGit) => `#!/bin/sh
# The checkout merge-on-green.sh runs from is at the PR's head (STUB_LOCAL_HEAD overrides).
if [ "$1 $2 $3 $4" = "rev-parse --verify --quiet HEAD" ]; then echo "\${STUB_LOCAL_HEAD:-$STUB_SHA}"; exit 0; fi
exec "${realGit}" "$@"
`;
  const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const CURL = `#!/bin/sh
case "$*" in *gateway-status*) echo '{"ledgerDeadLetter":{"status":"ok"}}' ;; *health*) echo '{"build":"${MERGE.slice(0, 7)}"}' ;; esac
`;
  const SLEEP = `#!/bin/sh
echo x >> "$STUB_DIR/sleeps"
`;
  const review = (id, state, commit, body = "Findings below.", login = BOT) => ({ id, state, commit_id: commit, body, user: { login } });
  const comment = (rid, body) => ({ pull_request_review_id: rid, body, user: { login: BOT } });
  const issue = (body, created_at = "2026-11-12T11:00:00Z") => ({ body, created_at, user: { login: BOT } });
  const SNARE_CLEAN = { id: 1, author_association: "MEMBER", created_at: "2026-11-12T10:30:00Z", user: { login: "member" }, body: `SNARE-SUMMARY-BEGIN\nHead: ${SHA}\nSnare: 0 critical, 0 high, 0 medium, 0 low | To fix before merging: 0\nSNARE-SUMMARY-END` };
  const summary = (sha, lines) => `${SUMMARY_MARKER}\n## Security Review\n\n${lines}\n\n<sub>Review 2 on this PR · \`${sha.slice(0, 7)}\` · requested</sub>`;
  const mog = (files, args = [], env = {}) => {
    const root = mkdtempSync(join(tmpdir(), "a402-mog-")), bin = join(root, "bin"), stubs = join(root, "stub"), cwd = join(root, "repo");
    for (const d of [bin, stubs, join(cwd, "scripts")]) mkdirSync(d, { recursive: true });
    copyFileSync(fileURLToPath(new URL("./merge-on-green.sh", import.meta.url)), join(cwd, "scripts", "merge-on-green.sh"));
    mkdirSync(join(cwd, "scripts", "lib"));
    for (const lib of ["snare-verdict.js", "required-reviews.js", "outside-review-summary.js"]) copyFileSync(fileURLToPath(new URL(`./lib/${lib}`, import.meta.url)), join(cwd, "scripts", "lib", lib));
    writeFileSync(join(cwd, "package.json"), '{"type":"module"}\n');
    writeFileSync(join(cwd, "scripts", "sync-dev-branch.sh"), "echo dev-sync-stub\n");
    for (const [n, body] of [["gh", GH], ["git", GIT(REAL_GIT)], ["curl", CURL], ["sleep", SLEEP]]) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
    // Every PR comments list also carries the other five reviews and a clean
    // Snare block for the head SHA from a member (scripts/test-snare-verdict.js
    // covers both gates); the Snare block is left out on the --no-snare path,
    // and the reviews block on the --no-reviews path (the override covers only
    // a PR with none posted: one that is there is read).
    const withSnare = { ...files };
    {
      const clean = args.includes("--no-snare") ? [reviewsComment(SHA)] : args.includes("--no-reviews") ? [SNARE_CLEAN] : [SNARE_CLEAN, reviewsComment(SHA)];
      if (!Object.keys(withSnare).some((n) => /^issue-comments(\.\d+)?\.json$/.test(n))) withSnare["issue-comments.json"] = [];
      for (const n of Object.keys(withSnare)) if (/^issue-comments(\.\d+)?\.json$/.test(n)) withSnare[n] = [...clean, ...withSnare[n]];
    }
    for (const [n, v] of Object.entries(withSnare)) writeFileSync(join(stubs, n), typeof v === "string" ? v : JSON.stringify(v));
    let out, code = 0;
    try {
      out = execFileSync("bash", ["scripts/merge-on-green.sh", ...(args.includes("--no-pr") ? args.filter((x) => x !== "--no-pr") : [PR, ...args])], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: stubs, STUB_SHA: SHA, STUB_MERGE: MERGE, GATE_WORKFLOW: "Deploy", TARGET_URL: "http://stub.invalid",
          OUTSIDE_REVIEW_BOT: BOT, OUTSIDE_REVIEW_SUMMARY_MARKER: SUMMARY_MARKER, OUTSIDE_REVIEW_BILLING_MARKER: BILLING_MARKER, OUTSIDE_REVIEW_WAIT_SECONDS: "180", OUTSIDE_REVIEW_POLL_SECONDS: "60", MERGE_NO_REVIEWS_PR: "", ...env } });
    } catch (e) { code = e.status; out = `${e.stdout}${e.stderr}`; }
    const calls = existsSync(join(stubs, "calls")) ? readFileSync(join(stubs, "calls"), "utf8").trim().split("\n") : [];
    const merged = existsSync(join(stubs, "merged")), sleeps = existsSync(join(stubs, "sleeps")) ? readFileSync(join(stubs, "sleeps"), "utf8").trim().split("\n").length : 0;
    rmSync(root, { recursive: true, force: true });
    return { out, code, merged, sleeps, calls };
  };
  const outsideReads = (r) => r.calls.filter((c) => /^api \S*\/pulls\/77\/reviews( |$)/.test(c) || c.startsWith("api repos/{owner}/{repo}/commits/")).length;

  // ---- the default path: no outside review is waited for ----
  let r = mog({});
  ok(r.code === 0 && r.merged && r.sleeps === 0 && outsideReads(r) === 0 && /REVIEWS: no review of a{40} requests changes/.test(r.out) && !/outside review/i.test(r.out), `default: CI green, a clean Snare block and no review at all merge at once, with no outside-review read (exit ${r.code}, ${r.sleeps} waits)`);
  ok(r.calls.find((c) => c.startsWith("pr merge"))?.includes(`--match-head-commit ${SHA}`), "default: the merge stays pinned to the tested SHA");
  ok(r.calls.filter((c) => /pulls\/77\/reviews\?per_page=100/.test(c)).length === 2 && r.calls.filter((c) => /pulls\/77\/reviews\?per_page=100/.test(c)).every((c) => c.includes("--paginate")), "default: the reviews are read twice, 100 per page with --paginate, before the merge");
  r = mog({ "issue-comments.json": [issue(summary(SHA, "**To fix before merging** (1)\n\n- 🟠 **HIGH** [x](y)"))], "reviews.json": [review(9, "COMMENTED", SHA, "- 🟠 **HIGH** finding")] });
  ok(r.code === 0 && r.merged && outsideReads(r) === 0, "default: an outside summary listing a High finding is not read without --outside-review (it runs only on request)");
  // The outside review runs once for a release: the head that carries its
  // fixes merges on its own Snare and reviews blocks, and nothing asks for or
  // waits on a second outside review.
  r = mog({ "issue-comments.json": [issue(summary(OLD, "**To fix before merging** (1)\n\n- 🟡 **MEDIUM** [x](y)"))], "reviews.json": [review(5, "COMMENTED", OLD)] });
  ok(r.code === 0 && r.merged && r.sleeps === 0 && outsideReads(r) === 0 && !/outside review/i.test(r.out), `default: the head that fixes an outside review's findings merges with no second outside review asked for or waited on (exit ${r.code}, ${r.sleeps} waits)`);
  r = mog({ "pr-reviews.json": [review(9, "CHANGES_REQUESTED", SHA, "Please fix the cap.", "member")] });
  ok(r.code === 1 && !r.merged && /changes requested on a{40} \(review 9 by member\)/.test(r.out), "reviews: a person's changes requested on the head SHA refuses");
  r = mog({ "pr-reviews.json": [review(9, "CHANGES_REQUESTED", SHA, "Fix it.", "member"), review(10, "APPROVED", SHA, "ok", "member"), review(11, "COMMENTED", SHA, "ok", "other")] });
  ok(r.code === 1 && !r.merged && /review 9 by member/.test(r.out), "reviews: changes requested on the head SHA refuses even after a later APPROVED or COMMENTED review");
  r = mog({ "pr-reviews.json": [review(9, "CHANGES_REQUESTED", SHA, "Fix it.", "member")] }, ["--no-snare"]);
  ok(r.code === 1 && !r.merged, "reviews: --no-snare does not skip the reviews gate");
  r = mog({ "pr-reviews.json": [review(9, "CHANGES_REQUESTED", SHA, "Fix it.", "member")] }, ["--no-reviews"], { MERGE_NO_REVIEWS_PR: PR });
  ok(r.code === 1 && !r.merged && /--no-reviews: the OWNER chose/.test(r.out) && /changes requested on a{40} \(review 9 by member\)/.test(r.out), "reviews: the owner's --no-reviews override does not skip a request for changes");
  r = mog({}, ["--no-reviews"], { MERGE_NO_REVIEWS_PR: PR });
  ok(r.code === 0 && r.merged && r.calls.find((c) => c.startsWith("pr merge"))?.includes(`--match-head-commit ${SHA}`), "CONTROL: with no request for changes the same override merges, pinned to the SHA");
  r = mog({ "pr-reviews.json": [review(5, "CHANGES_REQUESTED", OLD, "Fix it.", "member"), review(9, "DISMISSED", SHA, "Fix it.", "member"), review(10, "APPROVED", SHA, "ok", "member")] });
  ok(r.code === 0 && r.merged, "reviews: changes requested on an older SHA, or a dismissed review, does not refuse");
  r = mog({ "pr-reviews.json": `${JSON.stringify([review(4, "COMMENTED", SHA, "x", "member")])}${JSON.stringify([review(9, "CHANGES_REQUESTED", SHA, "Fix it.", "member")])}` });
  ok(r.code === 1 && !r.merged && /review 9 by member/.test(r.out), "reviews: a request for changes on the second page is read");
  r = mog({ "pr-reviews.fail": "" });
  ok(r.code === 1 && !r.merged && /reviews could not be read/.test(r.out), "reviews: a failed reviews read refuses");
  r = mog({ "pr-reviews.json": "not json" });
  ok(r.code === 1 && !r.merged && /reviews could not be read/.test(r.out), "reviews: an unparsable reviews read refuses");
  r = mog({ "pr-reviews.2.json": [review(9, "CHANGES_REQUESTED", SHA, "Late.", "member")] });
  ok(r.code === 1 && !r.merged && /re-reading the reviews/.test(r.out) && /review 9 by member/.test(r.out), "reviews: changes requested after the first read refuses at the re-read before the merge");

  // ---- arguments ----
  for (const bad of [["--no-outside"], ["--skip-review"], ["--no-snare", "--bogus"], ["dev", "-x"]]) {
    r = mog({}, bad);
    ok(r.code === 2 && !r.merged && /unknown option/.test(r.out) && /usage:/.test(r.out) && r.calls.length === 0, `an unknown flag (${bad.join(" ")}) refuses with usage before any read`);
  }
  r = mog({}, ["dev", "extra"]);
  ok(r.code === 2 && !r.merged && /too many arguments/.test(r.out) && r.calls.length === 0, "a third positional argument refuses with usage");
  r = mog({}, ["--no-pr"]);
  ok(r.code === 2 && !r.merged && /usage:/.test(r.out) && r.calls.length === 0, "no PR number refuses with usage");

  // ---- --outside-review: the bounded wait, on request ----
  const orv = (files, args = [], env = {}) => mog(files, ["--outside-review", ...args], env);
  for (const env of [{ OUTSIDE_REVIEW_BOT: "" }, { OUTSIDE_REVIEW_SUMMARY_MARKER: "" }]) {
    r = orv({ "issue-comments.json": [issue(summary(SHA, "✅ **No open security findings.**"))] }, [], env);
    ok(r.code === 1 && !r.merged && /--outside-review needs OUTSIDE_REVIEW_BOT/.test(r.out) && r.calls.length === 0, `outside review: requested with ${Object.keys(env)[0]} unset refuses before any read`);
  }
  r = orv({}, [], { OUTSIDE_REVIEW_WAIT_SECONDS: "soon" });
  ok(r.code === 1 && !r.merged && /whole seconds/.test(r.out), "outside review: a wait that is not whole seconds refuses");
  const CLEAN = issue(summary(SHA, "✅ **No open security findings.**"));
  r = orv({ "reviews.json": [review(9, "APPROVED", SHA, "Looks good.")], "issue-comments.json": [CLEAN] });
  ok(r.code === 0 && r.merged && /outside review 9 of a{40}: APPROVED, and its summary of a{40}/.test(r.out), `outside review: an approved review and a clean summary of the head SHA merge (exit ${r.code})`);
  r = orv({ "reviews.json": [review(9, "APPROVED", SHA, "Looks good.")] });
  ok(r.code === 1 && !r.merged && r.sleeps === 3 && /pinned summary comment is missing/.test(r.out) && !/may not re-review/.test(r.out), `outside review: a review of the head SHA with no summary waits, then refuses (${r.sleeps} waits)`);
  r = orv({ "reviews.json": [review(9, "APPROVED", SHA, "Looks good.")], "issue-comments.json": [issue(summary(OLD, "✅ **No open security findings.**"))] });
  ok(r.code === 1 && !r.merged && /summary comment is stale \(it names b{7}\)/.test(r.out), "outside review: a review of the head SHA beside a summary of an older SHA refuses");
  r = orv({ "reviews.json": [review(9, "APPROVED", SHA, "Looks good.")], "issue-comments.json": [issue(summary(SHA, "**To fix before merging** (1)\n\n- 🟠 **HIGH** [x](y)"))] });
  ok(r.code === 1 && !r.merged && /summary of a{40} lists a Critical or High/.test(r.out), "outside review: an approved review does not clear a High finding in the head SHA's summary");
  r = orv({ "reviews.json": [review(9, "CHANGES_REQUESTED", SHA)], "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged && /requested changes/.test(r.out), "outside review: changes requested on the head SHA refuses");
  r = orv({ "reviews.json": [review(9, "CHANGES_REQUESTED", SHA), review(10, "COMMENTED", SHA, "Looks good now.")], "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged && /requested changes on a{40} \(review 9\)/.test(r.out), "outside review: changes requested on the head SHA refuses even after a later COMMENTED review");
  r = orv({ "reviews.json": [review(9, "COMMENTED", SHA, "Flagged a finding.\n- 🟠 **HIGH** forged fence"), review(10, "COMMENTED", SHA, "Looks good.")], "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged && /Critical or High/.test(r.out), "outside review: a High finding in an earlier review body of the head SHA refuses");
  r = orv({ "reviews.json": [review(9, "COMMENTED", SHA)], "review-comments.json": [comment(9, "### 🔴 Key leak\n\n**Severity:** CRITICAL · **CWE-200**")], "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged, "outside review: a Critical finding in the review's own comments refuses");
  r = orv({ "reviews.json": [review(9, "COMMENTED", SHA)], "review-comments.json": [comment(8, "**Severity:** HIGH"), comment(9, "**Severity:** MEDIUM · **CWE-770**")], "issue-comments.json": [CLEAN] });
  ok(r.code === 0 && r.merged, "outside review: Medium findings merge, and a High in an older review's comments is not this review's");
  r = orv({ "reviews.json": [review(5, "APPROVED", OLD)], "issue-comments.json": [issue(summary(OLD, "✅ **No open security findings.**"))], "reviews.3.json": [review(5, "APPROVED", OLD), review(9, "APPROVED", SHA)], "issue-comments.3.json": [CLEAN] });
  ok(r.code === 0 && r.merged && r.sleeps === 2, `outside review: a review of an older SHA keeps it waiting until the head's arrives (${r.sleeps} waits)`);
  r = orv({ "reviews.json": [review(5, "APPROVED", OLD)], "issue-comments.json": [issue(summary(OLD, "✅ **No open security findings.**"))] });
  ok(r.code === 1 && !r.merged && r.sleeps === 3 && /owner decides/i.test(r.out) && /may not re-review commits pushed after the PR was opened/.test(r.out) && /re-request/.test(r.out) && /merge-on-green\.sh 77$/m.test(r.out), `outside review: no review of the head SHA in time refuses, says a later push may not be re-reviewed, and names re-request and the default run (${r.sleeps} waits)`);
  ok(/If one already read an earlier head, do not re-request it/.test(r.out) && /If no outside review has read this release, ask for one of a{40}/.test(r.out), "outside review: that refusal asks for a first review only, never a second one of a release already read");
  r = orv({ "issue-comments.json": [CLEAN] });
  ok(r.code === 0 && r.merged && /outside review summary of a{40}/.test(r.out), "outside review: a clean summary pinned to the head SHA (no review posted) merges");
  r = orv({ "issue-comments.json": [issue(summary(SHA, "**To fix before merging** (1)\n\n- 🟠 **HIGH** [x](y)"))] });
  ok(r.code === 1 && !r.merged, "outside review: a summary of the head SHA listing a High finding refuses");
  r = orv({ "issue-comments.json": [issue(summary(SHA, "**To fix before merging** (1)\n\n- 🟡 **MEDIUM** [x](y)"))] });
  ok(r.code === 1 && !r.merged && r.sleeps === 0 && /1 item\(s\) under "To fix before merging" \(1 MEDIUM\)/.test(r.out), "outside review: a summary of the head SHA listing only a Medium item to fix refuses, naming it");
  ok(/asked for once for a release, not again/.test(r.out) && /Snare re-checks the fixes on the new head/.test(r.out) && !/review a{40} again/.test(r.out) && /merge-on-green\.sh 77$/m.test(r.out), "outside review: a refusal on its findings sends the fixes to Snare and the default run, and asks for no second outside review");
  r = orv({ "issue-comments.json": [issue(summary(SHA, "**To fix before merging** (2)\n\n- 🟡 **MEDIUM** [x](y)"))] });
  ok(r.code === 1 && !r.merged && /lists 1/.test(r.out), "outside review: a summary whose count differs from its items refuses as unreadable");
  r = orv({ "issue-comments.json": [issue(`${SUMMARY_MARKER.replace("summary", "other")}\n<sub>Review 2 on this PR · \`${SHA.slice(0, 7)}\`</sub>`)] });
  ok(r.code === 1 && !r.merged && r.sleeps === 3, "outside review: a comment without the configured summary marker is not its summary");
  r = orv({ "issue-comments.json": [issue(`${BILLING_MARKER}\nCould not run.`)] });
  ok(r.code === 1 && !r.merged && r.sleeps === 0 && /could not review/.test(r.out), "outside review: the reviewer saying it could not run (after the head commit) stops at once for the owner");
  r = orv({ "issue-comments.json": [issue(`${BILLING_MARKER}\nCould not run.`)] }, [], { OUTSIDE_REVIEW_BILLING_MARKER: "" });
  ok(r.code === 1 && !r.merged && r.sleeps === 3 && !/could not review/.test(r.out), "outside review: with no could-not-run marker configured, the wait runs its course");
  r = orv({ "issue-comments.json": [issue(`${BILLING_MARKER}\nCould not run.`, "2026-11-12T09:00:00Z")] });
  ok(r.code === 1 && !r.merged && r.sleeps === 3 && !/could not review/.test(r.out), `outside review: a could-not-run comment from before the head commit does not count; the wait runs its course (${r.sleeps} waits)`);
  r = orv({ "issue-comments.json": [issue(`${BILLING_MARKER}\nCould not run.`, "2026-11-12T09:00:00Z")], "issue-comments.2.json": [issue(`${BILLING_MARKER}\nCould not run.`, "2026-11-12T09:00:00Z"), issue(`${BILLING_MARKER}\nStill no.`, "2026-11-12T10:30:00Z")] });
  ok(r.code === 1 && !r.merged && r.sleeps === 1 && /could not review/.test(r.out), `outside review: a could-not-run comment posted after the head commit stops the wait (${r.sleeps} waits)`);
  r = orv({ "reviews.1.fail": "", "issue-comments.json": [CLEAN] });
  ok(r.code === 0 && r.merged && r.sleeps === 1 && /outside review summary of a{40}/.test(r.out), `outside review: one failed reviews read keeps waiting, and the next good read merges (exit ${r.code}, ${r.sleeps} waits)`);
  r = orv({ "reviews.fail": "", "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged && r.sleeps === 3 && /read of the outside reviewer's reviews on PR 77 failed or could not be parsed/.test(r.out) && !/may not re-review/.test(r.out), `outside review: reviews that never read refuse at the deadline and name the read failure (${r.sleeps} waits)`);
  r = orv({ "reviews.1.json": [review(9, "COMMENTED", SHA, "Looks good.")], "reviews.2.json": [review(9, "COMMENTED", SHA, "Looks good."), review(10, "CHANGES_REQUESTED", SHA)], "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged && /requested changes on a{40} \(review 10\)/.test(r.out), "outside review: changes requested between the reviews read and the summary read refuses");
  r = orv({ "reviews.2.json": [review(10, "COMMENTED", SHA, "- 🟠 **HIGH** late finding")], "issue-comments.json": [CLEAN] });
  ok(r.code === 1 && !r.merged && /Critical or High finding on a{40} \(review 10\)/.test(r.out), "outside review: a High review that lands between the reads refuses");
  // The High sits in the review body, read first; a large comment body follows
  // it into the same check. A reader that quits at the first match leaves the
  // second writer a broken pipe, which pipefail would read as "no finding".
  for (let i = 0; i < 3; i++) {
    r = orv({ "reviews.json": [review(9, "COMMENTED", SHA, "- 🟠 **HIGH** early finding")], "review-comments.json": [comment(9, "x".repeat(400000))], "issue-comments.json": [CLEAN] });
    ok(r.code === 1 && !r.merged && /Critical or High finding on a{40} \(review 9\)/.test(r.out), `outside review: a High finding followed by a long comment refuses (run ${i + 1})`);
  }
  const mogSrc = readFileSync(new URL("./merge-on-green.sh", import.meta.url), "utf8");
  ok(!/\|\s*grep\s+(-[A-Za-z]*q|[^|\n]*\s-[A-Za-z]*q\b)/.test(mogSrc), "merge-on-green pipes into no grep -q (under pipefail, an early exit fails the pipeline)");
  // An outside reviewer may skip a draft PR, so the PR is marked ready once CI
  // is green and before the first read of its reviews.
  r = orv({ draft: "1", "reviews.json": [review(9, "APPROVED", SHA, "Looks good.")], "issue-comments.json": [CLEAN] });
  const readyAt = r.calls.findIndex((c) => c.startsWith("pr ready")), firstReviews = r.calls.findIndex((c) => /^api \S*\/pulls\/77\/reviews/.test(c)), rollupAt = r.calls.findIndex((c) => c.includes("statusCheckRollup"));
  ok(readyAt > rollupAt && rollupAt >= 0 && firstReviews > readyAt, `"pr ready" runs after the required checks and before the first reviews read (ready ${readyAt}, reviews ${firstReviews})`);
  ok(r.code === 0 && r.merged && r.sleeps === 0 && /outside review 9 of a{40}: APPROVED/.test(r.out), `outside review: a draft PR is marked ready before the wait, so its review arrives and it merges (exit ${r.code}, ${r.sleeps} waits)`);
  ok(r.calls.filter((c) => c.startsWith("pr ready")).length === 1 && r.calls.find((c) => c.startsWith("pr merge"))?.includes(`--match-head-commit ${SHA}`), "the PR is marked ready once and the merge stays pinned to the tested SHA");
  r = mog({ draft: "1" });
  ok(r.code === 0 && r.merged && r.calls.some((c) => c.startsWith("pr ready")), "default: a draft is still marked ready before merging");
  r = mog({}, ["dev", "--outside-review"], {});
  ok(r.code === 1 && !r.merged && /no outside review of a{40} arrived within 180s/.test(r.out), "outside review: the flag also works after the branch argument");
  r = orv({ "issue-comments.json": [CLEAN], "pr-reviews.json": [review(12, "CHANGES_REQUESTED", SHA, "Fix it.", "member")] });
  ok(r.code === 1 && !r.merged && /review 12 by member/.test(r.out), "outside review: a clean outside summary does not clear a person's changes requested on the head SHA");
}

// The pre-push hook (.githooks/pre-push) on the sync's own push: the sync moves
// the dev branch to main's head, commits main's CI already checked, so the hook
// lets it through without running the tree checks. Before, the hook ran them
// against the working tree, and a checkout whose node_modules lagged the tree
// threw importing a tool kit (scripts/test-no-third-party-names.js) and refused
// the sync. Here the names check is a stub that throws as that import did; a
// push of a commit main lacks still runs it and is refused (the control).
{
  const r = repo();
  const HOOK = fileURLToPath(new URL("../.githooks/pre-push", import.meta.url));
  const hooks = join(r.root, "hooks"); mkdirSync(hooks);
  copyFileSync(HOOK, join(hooks, "pre-push")); chmodSync(join(hooks, "pre-push"), 0o755);
  r.g("config", "core.hooksPath", hooks);
  mkdirSync(join(r.root, "work", "scripts"));
  // Untracked stubs in the working tree, where the hook reads them.
  writeFileSync(join(r.root, "work", "scripts", "test-commit-message-framing.js"), "process.exit(0);\n");
  writeFileSync(join(r.root, "work", "scripts", "test-no-third-party-names.js"), "await import('./no-such-kit-dependency.js');\n");
  r.g("push", "-q", "--no-verify", "origin", DEV);
  r.g("checkout", "-q", "main"); r.commit("m.txt", "main\n", "main moves on");
  execFileSync("git", ["push", "-q", "--no-verify", "origin", "main"], { cwd: join(r.root, "work"), stdio: "ignore" });
  const out = r.run();
  ok(/fast-forwarded/.test(out) && r.remote(DEV) === r.remote("main"), `pre-push: the sync's push of main's head passes the hook while the tree's name check throws (${out.slice(0, 300)})`);
  r.g("checkout", "-q", DEV); r.g("merge", "-q", "--ff-only", "origin/main");
  r.commit("n.txt", "new\n", "new work");
  let refused = "";
  try { execFileSync("git", ["push", "origin", DEV], { cwd: join(r.root, "work"), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { refused = `${e.stdout}${e.stderr}`; }
  ok(/third-party name check failed/.test(refused) && r.remote(DEV) === r.remote("main"), `control: a push of a commit main lacks still runs the checks and is refused (${refused.split("\n").filter(Boolean).slice(-1)[0] || "pushed"})`);
  ok((() => { try { execFileSync("git", ["push", "-q", "origin", `:refs/heads/${DEV}`], { cwd: join(r.root, "work"), stdio: "ignore" }); return true; } catch { return false; } })(), "a branch deletion sends no commit and passes the hook");
  rmSync(r.root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
