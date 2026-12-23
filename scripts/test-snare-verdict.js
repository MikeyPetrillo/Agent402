// merge-on-green.sh merges only on a clean Snare block posted for the exact
// SHA it merges (scripts/lib/snare-verdict.js). Offline: the verdict unit is
// called directly, then the real merge-on-green.sh runs end to end against
// stubbed gh, curl and sleep in a temp dir (no network, no GitHub). The
// reviews gate and the outside review (on request only, --outside-review) are
// covered by scripts/test-sync-dev-branch.js; here no review requests changes
// and no outside review is asked for, so each case reads the Snare gate alone.
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, copyFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snareVerdict, parseSnareBlock } from "./lib/snare-verdict.js";
import { requiredReviewsVerdict, parseReviewsBlock, REQUIRED_REVIEWS } from "./lib/required-reviews.js";
import { reviewsBlock, reviewsComment } from "./lib/reviews-block-fixture.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SHA = "a".repeat(40), OLD = "b".repeat(40), MERGE = "c".repeat(40);
const block = (head, counts = [0, 0, 0, 0, 0]) => `SNARE-SUMMARY-BEGIN\nHead: ${head}\nSnare: ${counts[0]} critical, ${counts[1]} high, ${counts[2]} medium, ${counts[3]} low | To fix before merging: ${counts[4]}\nSNARE-SUMMARY-END`;
let nextId = 100;
const c = (body, { assoc = "MEMBER", at = "2026-12-07T10:00:00Z" } = {}) => ({ id: nextId++, body, author_association: assoc, created_at: at, user: { login: "someone" } });

// ---- the verdict unit ----
{
  let v = snareVerdict([c(block(SHA))], SHA);
  ok(v.ok && /0 critical, 0 high, 0 medium, 0 low, to fix before merging: 0/.test(v.reason), "a clean block for the SHA from a member is accepted");
  for (const assoc of ["OWNER", "COLLABORATOR"]) ok(snareVerdict([c(block(SHA), { assoc })], SHA).ok, `a clean block from ${assoc} is accepted`);
  ok(snareVerdict([c("Ran it on the final head:\n\n```\n" + block(SHA) + "\n```\n")], SHA).ok, "a block inside a code fence with prose around it is accepted");
  ok(snareVerdict([c(block(SHA).replace(/\n/g, "\r\n"))], SHA).ok, "a block with CRLF line ends is accepted");

  v = snareVerdict([c(block(OLD))], SHA);
  ok(!v.ok && v.reason.includes(`no Snare block names ${SHA}`) && v.reason.includes(OLD), "a block for another SHA is refused and names the SHA it holds");
  v = snareVerdict([], SHA);
  ok(!v.ok && /no Snare block was posted/.test(v.reason), "no block at all is refused");
  v = snareVerdict([c("LGTM")], SHA);
  ok(!v.ok && /no Snare block was posted/.test(v.reason), "comments without a block are refused as no block");

  for (const [i, counts] of [[0, [1, 0, 0, 0, 1]], [1, [0, 1, 0, 0, 1]], [2, [0, 0, 1, 0, 1]], [3, [0, 0, 0, 1, 0]], [4, [0, 0, 0, 0, 1]]]) {
    v = snareVerdict([c(block(SHA, counts))], SHA);
    ok(!v.ok && /reads \d+ critical/.test(v.reason), `a block with a nonzero count is refused (position ${i}: ${counts.join(",")})`);
  }

  const malformed = [
    ["a short Head", block(SHA).replace(`Head: ${SHA}`, `Head: ${SHA.slice(0, 7)}`)],
    ["an uppercase Head", block("A".repeat(40))],
    ["a counts line with a word changed", block(SHA).replace("To fix before merging", "To fix")],
    ["a counts line with a negative", block(SHA).replace("0 high", "-0 high")],
    ["the findings list left in", block(SHA).replace("\nSNARE-SUMMARY-END", "\nnone\nSNARE-SUMMARY-END")],
    ["no end marker", block(SHA).replace("\nSNARE-SUMMARY-END", "")],
    ["two blocks in one comment", `${block(SHA)}\n${block(SHA)}`],
    ["markers in the wrong order", `SNARE-SUMMARY-END\nHead: ${SHA}\nSnare: 0 critical, 0 high, 0 medium, 0 low | To fix before merging: 0\nSNARE-SUMMARY-BEGIN`],
    ["no Head line", "SNARE-SUMMARY-BEGIN\nSnare: 0 critical, 0 high, 0 medium, 0 low | To fix before merging: 0\nSNARE-SUMMARY-END"],
  ];
  for (const [what, body] of malformed) {
    v = snareVerdict([c(body)], SHA);
    ok(!v.ok, `a malformed block is refused: ${what} (${v.reason})`);
  }
  v = snareVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c("SNARE-SUMMARY-BEGIN\nsomething else\nSNARE-SUMMARY-END", { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(!v.ok && /malformed/.test(v.reason), "a newer malformed block with no readable Head refuses even beside an older clean one");
  ok(parseSnareBlock("no markers here") === null && parseSnareBlock(undefined) === null, "a comment without markers holds no block");

  // Outside commenters cannot satisfy the gate, and cannot block it either.
  for (const assoc of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", null, "member"]) {
    v = snareVerdict([c(block(SHA), { assoc })], SHA);
    ok(!v.ok && /ignored/.test(v.reason), `a clean block from a non-member (${assoc}) is ignored`);
  }
  v = snareVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(SHA, [0, 2, 0, 0, 2]), { assoc: "NONE", at: "2026-12-07T11:00:00Z" })], SHA);
  ok(v.ok, "a newer block from a non-member does not override a member's clean block");

  // The newest block for the SHA decides.
  v = snareVerdict([c(block(SHA, [0, 1, 0, 0, 1]), { at: "2026-12-07T09:00:00Z" }), c(block(SHA), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(v.ok, "newest wins: a clean block after a failing one passes");
  v = snareVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(SHA, [0, 1, 0, 0, 1]), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(!v.ok, "newest wins: a failing block after a clean one refuses");
  v = snareVerdict([c(block(SHA, [0, 1, 0, 0, 1]), { at: "2026-12-07T10:00:00Z" }), c(block(SHA), { at: "2026-12-07T09:00:00Z" })], SHA);
  ok(!v.ok, "newest wins by created_at, not by list order");
  v = snareVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(OLD, [3, 3, 3, 3, 9]), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(v.ok, "a newer block for another SHA does not displace the block for this SHA");
  v = snareVerdict([c(block(OLD), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(!v.ok, "a clean block for an older SHA does not count for the head");

  ok(!snareVerdict([c(block(SHA))], "abc").ok && !snareVerdict("not a list", SHA).ok, "a bad SHA or a non-list input is refused");
}

// ---- merge-on-green.sh end to end ----
const GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), D = process.env.STUB_DIR, a = process.argv.slice(2), j = a.join(" ");
const out = (s) => { fs.writeSync(1, String(s) + "\\n"); process.exit(0); };
fs.appendFileSync(path.join(D, "calls"), j + "\\n");
if (a[0] === "pr" && a[1] === "view") {
  if (j.includes("headRefOid")) out(process.env.STUB_SHA);
  if (j.includes("isCrossRepository")) out("false");
  if (j.includes("headRefName")) out("dev");
  if (j.includes("author")) out("false");
  if (j.includes("statusCheckRollup")) out("CodeQL=SUCCESS");
  if (j.includes("mergeCommit")) out(fs.existsSync(path.join(D, "merged")) ? process.env.STUB_MERGE : "");
}
if (a[0] === "pr" && a[1] === "ready") out("");
if (a[0] === "pr" && a[1] === "merge") { fs.writeFileSync(path.join(D, "merged"), j); out("merged"); }
if (a[0] === "run" && a[1] === "list") out(j.includes("--branch main") ? "222" : "111");
if (a[0] === "run" && a[1] === "watch") process.exit(0);
if (a[0] === "run" && a[1] === "view") out("test-unit=success");
if (a[0] === "api" && a[1].endsWith("/rules/branches/main")) out("CodeQL");
if (a[0] === "api" && /\\/pulls\\/\\d+\\/reviews\\?per_page=100$/.test(a[1]) && a.includes("--paginate")) out("[]");
if (a[0] === "api" && /\\/issues\\/\\d+\\/comments\\?per_page=100$/.test(a[1]) && a.includes("--paginate")) {
  // The Nth read serves comments.N when the case wrote one (a block posted
  // after the first read), else comments.
  const nf = path.join(D, "reads"), n = (fs.existsSync(nf) ? Number(fs.readFileSync(nf, "utf8")) : 0) + 1;
  fs.writeFileSync(nf, String(n));
  const p = fs.existsSync(path.join(D, "comments." + n)) ? path.join(D, "comments." + n) : path.join(D, "comments");
  if (!fs.existsSync(p)) process.exit(1);
  out(fs.readFileSync(p, "utf8"));
}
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
function mog(comments, args = [], later = {}, { reviews = true, env = {}, reader = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "a402-snare-")), bin = join(root, "bin"), stubs = join(root, "stub"), cwd = join(root, "repo");
  for (const d of [bin, stubs, join(cwd, "scripts", "lib")]) mkdirSync(d, { recursive: true });
  copyFileSync(fileURLToPath(new URL("./merge-on-green.sh", import.meta.url)), join(cwd, "scripts", "merge-on-green.sh"));
  for (const lib of ["snare-verdict.js", "required-reviews.js"]) copyFileSync(fileURLToPath(new URL(`./lib/${lib}`, import.meta.url)), join(cwd, "scripts", "lib", lib));
  // The other five reviews are recorded and clean, unless the case says otherwise.
  if (Array.isArray(comments) && reviews) comments = [reviewsComment(SHA), ...comments];
  if (reviews) later = Object.fromEntries(Object.entries(later).map(([n, l]) => [n, [reviewsComment(SHA), ...l]]));
  // `reader`: a stand-in for the reviews reader, for a read that fails in a way of its own.
  if (reader !== null) writeFileSync(join(cwd, "scripts", "lib", "required-reviews.js"), reader);
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(cwd, "scripts", "sync-dev-branch.sh"), "echo dev-sync-stub\n");
  for (const [n, body] of [["gh", GH], ["git", GIT(REAL_GIT)], ["curl", CURL], ["sleep", "#!/bin/sh\n"]]) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  // A string is written as gh's raw output (pages concatenated); undefined is a failed read.
  if (comments !== undefined) writeFileSync(join(stubs, "comments"), typeof comments === "string" ? comments : JSON.stringify(comments));
  // later[n]: what the nth read of the comments serves instead.
  for (const [n, list] of Object.entries(later)) writeFileSync(join(stubs, `comments.${n}`), JSON.stringify(list));
  let out, code = 0;
  try {
    out = execFileSync("bash", ["scripts/merge-on-green.sh", "77", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: stubs, STUB_SHA: SHA, STUB_MERGE: MERGE, GATE_WORKFLOW: "Deploy", TARGET_URL: "http://stub.invalid", MERGE_NO_REVIEWS_PR: "", ...env } });
  } catch (e) { code = e.status; out = `${e.stdout}${e.stderr}`; }
  const merged = existsSync(join(stubs, "merged"));
  const calls = existsSync(join(stubs, "calls")) ? readFileSync(join(stubs, "calls"), "utf8").trim().split("\n") : [];
  rmSync(root, { recursive: true, force: true });
  return { out, code, merged, calls };
}
{
  let r = mog([c(block(SHA))]);
  ok(r.code === 0 && r.merged && /Snare's block for a{40}/.test(r.out), `end to end: a clean member block for the head merges (exit ${r.code})`);
  ok(r.calls.find((x) => x.startsWith("pr merge"))?.includes(`--match-head-commit ${SHA}`), "end to end: the merge stays pinned to the tested SHA");
  r = mog(`${JSON.stringify([c("first page")])}${JSON.stringify([c(block(SHA)), reviewsComment(SHA)])}`);
  ok(r.code === 0 && r.merged, "end to end: a block on the second page of comments is read");
  r = mog([c(block(OLD))]);
  ok(r.code === 1 && !r.merged && /no Snare block names a{40}/.test(r.out) && /--no-snare/.test(r.out), "end to end: a block for another SHA refuses and names the override");
  r = mog([c(block(SHA, [0, 1, 0, 0, 1]))]);
  ok(r.code === 1 && !r.merged && /reads 0 critical, 1 high/.test(r.out), "end to end: nonzero counts refuse");
  r = mog([c(block(SHA).replace("Head:", "Head "))]);
  ok(r.code === 1 && !r.merged, "end to end: a malformed block refuses");
  r = mog([c(block(SHA), { assoc: "NONE" })]);
  ok(r.code === 1 && !r.merged && /ignored/.test(r.out), "end to end: a non-member's clean block is ignored and refuses");
  r = mog([c(block(SHA, [1, 0, 0, 0, 1]), { at: "2026-12-07T09:00:00Z" }), c(block(SHA), { at: "2026-12-07T10:00:00Z" })]);
  ok(r.code === 0 && r.merged, "end to end: newest wins");
  r = mog([]);
  ok(r.code === 1 && !r.merged && /no Snare block was posted/.test(r.out), "end to end: no block refuses");
  r = mog(undefined);
  ok(r.code === 1 && !r.merged && /could not be read/.test(r.out), "end to end: a failed comments read refuses");
  r = mog("not json");
  ok(r.code === 1 && !r.merged && /could not be read/.test(r.out), "end to end: an unparsable comments read refuses");
  // A block for the same SHA posted after the first read is read again right before the merge.
  r = mog([c(block(SHA), { at: "2026-12-07T09:00:00Z" })], [], { 2: [c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(SHA, [0, 0, 1, 0, 1]), { at: "2026-12-07T10:00:00Z" })] });
  ok(r.code === 1 && !r.merged && /re-reading Snare's block/.test(r.out) && /reads 0 critical, 0 high, 1 medium/.test(r.out) && r.calls.filter((x) => /issues\/77\/comments/.test(x)).length === 2, `end to end: a non-clean block for the same SHA posted after the first read refuses the merge (exit ${r.code})`);
  r = mog([c(block(SHA))]);
  ok(r.calls.filter((x) => /issues\/77\/comments\?per_page=100/.test(x)).length === 2, "end to end: the block is read twice, 100 comments per page, before the merge");
  r = mog([], ["--no-snare"]);
  ok(r.code === 0 && r.merged && /--no-snare: the OWNER chose to merge PR #77 WITHOUT/.test(r.out), "end to end: --no-snare merges without a Snare block, and says so loudly");
  r = mog(undefined, ["--no-snare"]);
  ok(r.code === 1 && !r.merged && /could not be read/.test(r.out), "end to end: --no-snare with unreadable comments still refuses, since the other reviews cannot be checked");
  r = mog([], ["dev", "--no-snare"]);
  ok(r.code === 0 && r.merged, "end to end: --no-snare also works after the branch argument");
  r = mog([c(block(OLD))], ["--no-snare"]);
  ok(r.code === 0 && r.merged, "end to end: --no-snare merges past a block for another SHA");
}

// ---- the other five reviews, required on the same SHA ----
{
  const rc = (body, opts) => c(body, opts);
  ok(REQUIRED_REVIEWS.length === 5 && requiredReviewsVerdict([rc(reviewsBlock(SHA))], SHA).ok, "a block with all five reviews clean passes");
  for (const name of REQUIRED_REVIEWS) {
    let v = requiredReviewsVerdict([rc(reviewsBlock(SHA, { drop: [name] }))], SHA);
    ok(!v.ok && v.reason.includes(`${name} is missing`), `without ${name} it refuses and names it`);
    v = requiredReviewsVerdict([rc(reviewsBlock(SHA, { verdict: { [name]: "SHIP AFTER FIXES | To fix before merging: 2" } }))], SHA);
    ok(!v.ok && v.reason.includes(`${name} reads SHIP AFTER FIXES, to fix before merging: 2`), `${name} with something to fix refuses and names it`);
  }
  const bad = [
    ["SHIP with a nonzero count", reviewsBlock(SHA, { verdict: { Devil: "SHIP | To fix before merging: 1" } })],
    ["SHIP AFTER FIXES with 0", reviewsBlock(SHA, { verdict: { Devil: "SHIP AFTER FIXES | To fix before merging: 0" } })],
    ["DO NOT SHIP", reviewsBlock(SHA, { verdict: { Devil: "DO NOT SHIP | To fix before merging: 0" } })],
    ["a review not run", reviewsBlock(SHA, { verdict: { Devil: "not run" } })],
    ["a review listed twice", reviewsBlock(SHA).replace("\nREVIEWS-SUMMARY-END", "\nDevil: SHIP | To fix before merging: 0\nREVIEWS-SUMMARY-END")],
    ["an extra line", reviewsBlock(SHA).replace("\nREVIEWS-SUMMARY-END", "\nnone\nREVIEWS-SUMMARY-END")],
    ["a short Head", reviewsBlock(SHA.slice(0, 7))],
    ["no end marker", reviewsBlock(SHA).replace("\nREVIEWS-SUMMARY-END", "")],
    ["two blocks", `${reviewsBlock(SHA)}\n${reviewsBlock(SHA)}`],
    ["another SHA", reviewsBlock(OLD)],
  ];
  for (const [what, body] of bad) ok(!requiredReviewsVerdict([rc(body)], SHA).ok, `refused: ${what}`);
  ok(!requiredReviewsVerdict([], SHA).ok && REQUIRED_REVIEWS.every((n) => requiredReviewsVerdict([], SHA).reason.includes(n)), "no block at all refuses and names all five");
  ok(!requiredReviewsVerdict([rc(reviewsBlock(SHA), { assoc: "NONE" })], SHA).ok, "an outside commenter's block is ignored");
  const at = (h) => ({ at: `2026-12-07T${h}:00:00Z` });
  ok(!requiredReviewsVerdict([rc(reviewsBlock(SHA), at("09")), rc(reviewsBlock(SHA, { drop: ["Devil"] }), at("10"))], SHA).ok, "newest wins: a later incomplete block refuses");
  ok(requiredReviewsVerdict([rc(reviewsBlock(SHA, { drop: ["Devil"] }), at("09")), rc(reviewsBlock(SHA), at("10"))], SHA).ok, "newest wins: a later complete block passes");
  ok(requiredReviewsVerdict([rc(reviewsBlock(SHA), at("09")), rc(reviewsBlock(OLD, { drop: ["Devil"] }), at("10"))], SHA).ok, "a newer block for another SHA does not displace this one");
  ok(parseReviewsBlock("no markers") === null && snareVerdict([rc(reviewsBlock(SHA))], SHA).ok === false, "a reviews block is not a Snare block");
  // The outside review runs on request, once for a release: it is not a
  // required review, so no block needs a line for it and none may carry one.
  ok(!REQUIRED_REVIEWS.some((n) => /outside/i.test(n)) && requiredReviewsVerdict([rc(reviewsBlock(SHA))], SHA).ok, "the outside review is not one of the required reviews: a block without it passes");
  ok(!requiredReviewsVerdict([rc(reviewsBlock(SHA).replace("\nREVIEWS-SUMMARY-END", "\nOutside review: SHIP | To fix before merging: 0\nREVIEWS-SUMMARY-END"))], SHA).ok, "refused: a line for the outside review, which the block never records");

  const only = { reviews: false };
  let r = mog([c(block(SHA))], [], {}, only);
  ok(r.code === 1 && !r.merged && /no reviews block was posted/.test(r.out), "end to end: green CI and a clean Snare block alone no longer merge");
  ok(!/re-reading/.test(r.out), "end to end: a missing review refuses at the first read, before any outside wait");
  r = mog([c(block(SHA)), c(reviewsBlock(SHA, { drop: ["Copy rules"] }))], [], {}, only);
  ok(r.code === 1 && !r.merged && /Copy rules is missing/.test(r.out), "end to end: one missing review refuses by name");
  ok(/Record each review named above for a{40}/.test(r.out) && /reads only the changes since, in its own area/.test(r.out) && !/Run each review/.test(r.out) && !/outside review/i.test(r.out), "end to end: the refusal asks for the verdict to be recorded for this head, not for every review to start over, and for no outside review");
  r = mog([c(reviewsBlock(SHA, { drop: ["Copy rules"] }))], ["--no-snare"], {}, only);
  ok(r.code === 1 && !r.merged, "end to end: --no-snare does not skip the other reviews");
  r = mog([c(block(SHA)), c(reviewsBlock(SHA))], [], { 2: [c(block(SHA)), c(reviewsBlock(SHA), at("09")), c(reviewsBlock(SHA, { verdict: { Devil: "DO NOT SHIP | To fix before merging: 1" } }), at("11"))] }, only);
  ok(r.code === 1 && !r.merged && /Devil reads DO NOT SHIP/.test(r.out), "end to end: a verdict that changes before the merge refuses it");

  // What surprises an operator fails closed, as Snare's block does, and the
  // refusal says which it was and what to do.
  const later = at("11");
  let v = requiredReviewsVerdict([rc(reviewsBlock(SHA), at("09")), rc("Posted the REVIEWS-SUMMARY-BEGIN block above, merging now.", later)], SHA);
  ok(!v.ok && /quotes or names a marker without holding a block/.test(v.reason) && /post the block again in a new comment/.test(v.reason), "a later comment that only names the marker refuses, and the refusal says to post the block again in a new comment");
  v = requiredReviewsVerdict([rc(reviewsBlock(SHA), at("09")), rc(`${reviewsBlock(SHA).split("\n").map((l) => `> ${l}`).join("\n")}\n\nlooks right`, later)], SHA);
  ok(!v.ok && /quotes or names a marker without holding a block/.test(v.reason), "a later quoted reply of the block refuses the same way");
  v = requiredReviewsVerdict([rc(reviewsBlock(SHA).replace("\nDevil", "\n\nDevil"))], SHA);
  ok(!v.ok && /it holds a blank line/.test(v.reason) && !/is missing/.test(v.reason), "a blank line inside the block refuses and is named");
  v = requiredReviewsVerdict([rc(reviewsBlock(SHA).replace("\nREVIEWS-SUMMARY-END", ""))], SHA);
  ok(!v.ok && /does not hold one begin marker followed by one end marker/.test(v.reason) && !/quotes or names/.test(v.reason), "a block missing a marker is not described as a quote");
  ok(requiredReviewsVerdict([rc(reviewsBlock(SHA), at("09")), rc("The reviews are in, merging now.", later)], SHA).ok, "CONTROL: a later comment that names no marker changes nothing");
  // The two blocks are read apart: each reader takes its own markers, so one
  // comment that holds both passes as two comments do. The Snare refusal names
  // the one surprise it shares with this reader.
  r = mog([c(`${block(SHA)}\n\n${reviewsBlock(SHA)}`)], [], {}, only);
  ok(r.code === 0 && r.merged, "end to end: Snare's block and the reviews block in one comment are each read, and merge");
  r = mog([c(block(SHA), at("09")), c("Posted the SNARE-SUMMARY-BEGIN block above.", later)]);
  ok(r.code === 1 && !r.merged && /malformed/.test(r.out) && /a later comment that quotes or names its marker is read as a malformed block: post the block again after it/.test(r.out), "end to end: a later comment naming Snare's marker refuses, and the refusal says why and what to do");

  // ---- the owner's override of the reviews block: off by default ----
  const named = { reviews: false, env: { MERGE_NO_REVIEWS_PR: "77" } };
  r = mog([c(block(SHA))], ["--no-reviews"], {}, only);
  ok(r.code === 1 && !r.merged && /--no-reviews is off/.test(r.out) && /the owner has set MERGE_NO_REVIEWS_PR to this PR's number/.test(r.out) && !r.calls.some((x) => x.startsWith("api ")), "end to end: --no-reviews alone is refused before anything is read, and names the owner's variable");
  ok(!/MERGE_NO_REVIEWS_PR=/.test(r.out) && !/merge-on-green\.sh 77 --no-reviews/.test(r.out) && /Setting it is the owner's step/.test(r.out), "end to end: that refusal prints no ready command that turns the override on");
  for (const [what, value] of [["another PR", "78"], ["a yes", "on"], ["a longer number", "770"], ["an empty value", ""]]) {
    r = mog([c(block(SHA))], ["--no-reviews"], {}, { reviews: false, env: { MERGE_NO_REVIEWS_PR: value } });
    ok(r.code === 1 && !r.merged && /--no-reviews is off/.test(r.out), `end to end: --no-reviews with MERGE_NO_REVIEWS_PR naming ${what} is refused`);
  }
  r = mog([c(block(SHA))], [], {}, named);
  ok(r.code === 1 && !r.merged && /no reviews block was posted/.test(r.out), "end to end: MERGE_NO_REVIEWS_PR without the flag skips nothing");
  r = mog([c(block(SHA))], ["--no-reviews"], {}, named);
  ok(r.code === 0 && r.merged && (r.out.match(/--no-reviews: the OWNER chose to merge PR #77 WITHOUT the/g) || []).length === 2 && /were NOT checked here/.test(r.out) && /Snare's block for a{40}/.test(r.out) && r.calls.find((x) => x.startsWith("pr merge"))?.includes(`--match-head-commit ${SHA}`),
    "end to end: with the flag and this PR named, a green run with Snare's clean block merges without the reviews block, pinned to the SHA, and says so loudly at both reads");
  r = mog([c(block(SHA))], ["dev", "--no-reviews"], {}, named);
  ok(r.code === 0 && r.merged, "end to end: --no-reviews also works after the branch argument");
  r = mog([], ["--no-reviews"], {}, named);
  ok(r.code === 1 && !r.merged && /no Snare block was posted/.test(r.out), "end to end: --no-reviews does not skip Snare");
  r = mog([c(block(SHA, [0, 1, 0, 0, 1]))], ["--no-reviews"], {}, named);
  ok(r.code === 1 && !r.merged, "end to end: --no-reviews does not merge past a Snare block with a finding");
  r = mog([c(block(SHA))], ["--no-reviews", "--no-snare"], {}, named);
  ok(r.code === 1 && !r.merged && /cannot be used with --no-snare/.test(r.out) && !r.calls.some((x) => x.startsWith("api ")), "end to end: --no-reviews with --no-snare is refused: no merge skips every review");
  r = mog(undefined, ["--no-reviews"], {}, named);
  ok(r.code === 1 && !r.merged && /could not be read/.test(r.out), "end to end: --no-reviews with unreadable comments still refuses");
  r = mog([c(block(SHA))], ["--no-reviews"], { 2: [c(block(SHA), at("09")), c(block(SHA, [0, 1, 0, 0, 1]), at("11"))] }, named);
  ok(r.code === 1 && !r.merged, "end to end: under --no-reviews a Snare verdict that changes before the merge still refuses it");
  r = mog([c(reviewsBlock(SHA, { drop: ["Copy rules"] }))], ["--no-snare"], {}, named);
  ok(r.code === 1 && !r.merged && /Copy rules is missing/.test(r.out), "end to end: with this PR named, --no-snare alone still needs the five reviews");

  // ---- the override never sets aside a reviews block that is posted ----
  // It covers one answer: no trusted reviews block anywhere on the PR. A block
  // that is there is read under it, at both reads.
  const banner = /--no-reviews: the OWNER chose/, kept = /--no-reviews sets aside only a PR that carries no reviews block/;
  const notShip = reviewsBlock(SHA, { verdict: { Devil: "DO NOT SHIP | To fix before merging: 3" } });
  r = mog([c(block(SHA)), c(notShip)], ["--no-reviews"], {}, named);
  ok(r.code === 1 && !r.merged && /Devil reads DO NOT SHIP, to fix before merging: 3/.test(r.out) && kept.test(r.out) && !banner.test(r.out),
    `end to end: with the flag and this PR named, a reviews block for the SHA reading DO NOT SHIP refuses the merge (exit ${r.code})`);
  r = mog([c(block(SHA)), c(notShip)], [], {}, only);
  ok(r.code === 1 && !r.merged && /Devil reads DO NOT SHIP/.test(r.out) && !kept.test(r.out), "CONTROL: the same block refuses without the override, in the default words");
  for (const [what, body, says] of [
    ["one that reads SHIP AFTER FIXES", reviewsBlock(SHA, { verdict: { "Money and security": "SHIP AFTER FIXES | To fix before merging: 1" } }), /Money and security reads SHIP AFTER FIXES/],
    ["one that lacks a review", reviewsBlock(SHA, { drop: ["Copy rules"] }), /Copy rules is missing/],
    ["one for an earlier head", reviewsBlock(OLD), /no reviews block names a{40}; the posted block\(s\) name b{40}/],
    ["a failing one for an earlier head", reviewsBlock(OLD, { verdict: { Devil: "DO NOT SHIP | To fix before merging: 3" } }), /the posted block\(s\) name b{40}/],
    ["one that cannot be read", reviewsBlock(SHA).replace("\nREVIEWS-SUMMARY-END", ""), /does not hold one begin marker followed by one end marker/],
    ["a comment that only names its marker", "Will post the REVIEWS-SUMMARY-BEGIN block later.", /quotes or names a marker without holding a block/],
  ]) {
    r = mog([c(block(SHA)), c(body)], ["--no-reviews"], {}, named);
    ok(r.code === 1 && !r.merged && says.test(r.out) && kept.test(r.out) && !banner.test(r.out), `end to end: under the override a posted reviews block is read: ${what} refuses (exit ${r.code})`);
  }
  r = mog([c(block(SHA)), c(reviewsBlock(SHA), at("09")), c(notShip, at("11"))], ["--no-reviews"], {}, named);
  ok(r.code === 1 && !r.merged && /Devil reads DO NOT SHIP/.test(r.out), "end to end: under the override the newest block for the SHA decides, as without it");
  r = mog([c(block(SHA))], ["--no-reviews"], { 2: [c(block(SHA)), c(notShip)] }, named);
  ok(r.code === 1 && !r.merged && banner.test(r.out) && /re-reading the required reviews/.test(r.out) && /Devil reads DO NOT SHIP/.test(r.out) && kept.test(r.out),
    "end to end: a failing reviews block posted after the first read refuses the override's merge at the second read");
  r = mog([c(block(SHA)), c(reviewsBlock(SHA))], ["--no-reviews"], {}, named);
  ok(r.code === 0 && r.merged && !banner.test(r.out) && (r.out.match(/--no-reviews set nothing aside: the reviews block for a{40} was read, and it passes/g) || []).length === 2 && /all read SHIP with nothing to fix/.test(r.out),
    "CONTROL: under the override a clean reviews block for the SHA is read and merges, and the run says the override set nothing aside");
  r = mog([c(block(SHA)), c(notShip, { assoc: "NONE" })], ["--no-reviews"], {}, named);
  ok(r.code === 0 && r.merged && (r.out.match(banner) || []).length === 1 && (r.out.match(/none is posted on the PR/g) || []).length === 2,
    "CONTROL: an outside commenter's block is no reviews block: it cannot satisfy the gate, and cannot stop the owner's override");

  // A read that fails in a way of its own is no "none posted": the override
  // needs the reader's exit 3 AND its own sentence.
  for (const [what, reader] of [["exits 3 and says nothing", "process.exit(3);\n"], ["exits 3 with other words", 'console.log("REQUIRED REVIEWS: something else"); process.exit(3);\n'], ["says none was posted and exits 1", 'console.log("REQUIRED REVIEWS: no reviews block was posted on the PR"); process.exit(1);\n'], ["crashes", 'throw new Error("boom");\n']]) {
    r = mog([c(block(SHA))], ["--no-reviews"], {}, { ...named, reader });
    ok(r.code === 1 && !r.merged && !banner.test(r.out) && /not merging/.test(r.out), `end to end: under the override a reviews reader that ${what} refuses the merge (exit ${r.code})`);
  }
  // The reader says which refusal it is: `posted` and the CLI's exit status.
  const cli = (comments) => spawnSync(process.execPath, [fileURLToPath(new URL("./lib/required-reviews.js", import.meta.url)), SHA], { input: typeof comments === "string" ? comments : JSON.stringify(comments), encoding: "utf8" }).status;
  ok(requiredReviewsVerdict([], SHA).posted === false && requiredReviewsVerdict([rc("no block here")], SHA).posted === false && requiredReviewsVerdict([rc(notShip, { assoc: "NONE" })], SHA).posted === false, "no trusted reviews block on the PR: posted is false");
  ok(requiredReviewsVerdict([rc(notShip)], SHA).posted === true && requiredReviewsVerdict([rc(reviewsBlock(OLD))], SHA).posted === true && requiredReviewsVerdict([rc("names REVIEWS-SUMMARY-END only")], SHA).posted === true && requiredReviewsVerdict([rc(reviewsBlock(SHA))], SHA).posted === true,
    "a trusted block that fails, names another head, cannot be read or passes: posted is true");
  ok(requiredReviewsVerdict("not a list", SHA).posted === null && requiredReviewsVerdict([], "abc").posted === null, "unreadable input is neither");
  ok(cli([rc(reviewsBlock(SHA))]) === 0 && cli([]) === 3 && cli([rc(notShip, { assoc: "NONE" })]) === 3, "the reader exits 0 on a pass and 3 only when the PR carries no trusted reviews block");
  ok(cli([rc(notShip)]) === 1 && cli([rc(reviewsBlock(OLD))]) === 1 && cli([rc(reviewsBlock(SHA, { drop: ["Devil"] }))]) === 1 && cli([rc("names REVIEWS-SUMMARY-END only")]) === 1 && cli("not json") === 2,
    "the reader exits 1 on every posted block that does not pass, and 2 on unreadable input: never the status the override sets aside");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
