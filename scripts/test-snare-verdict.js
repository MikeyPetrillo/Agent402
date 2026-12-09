// merge-on-green.sh merges only on a clean Snare block posted for the exact
// SHA it merges (scripts/lib/snare-verdict.js). Offline: the verdict unit is
// called directly, then the real merge-on-green.sh runs end to end against
// stubbed gh, curl and sleep in a temp dir (no network, no GitHub). The
// reviews gate and the outside review (on request only, --outside-review) are
// covered by scripts/test-sync-dev-branch.js; here no review requests changes
// and no outside review is asked for, so each case reads the Snare gate alone.
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, copyFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snareVerdict, parseSnareBlock } from "./lib/snare-verdict.js";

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
function mog(comments, args = [], later = {}) {
  const root = mkdtempSync(join(tmpdir(), "a402-snare-")), bin = join(root, "bin"), stubs = join(root, "stub"), cwd = join(root, "repo");
  for (const d of [bin, stubs, join(cwd, "scripts", "lib")]) mkdirSync(d, { recursive: true });
  copyFileSync(fileURLToPath(new URL("./merge-on-green.sh", import.meta.url)), join(cwd, "scripts", "merge-on-green.sh"));
  copyFileSync(fileURLToPath(new URL("./lib/snare-verdict.js", import.meta.url)), join(cwd, "scripts", "lib", "snare-verdict.js"));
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
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: stubs, STUB_SHA: SHA, STUB_MERGE: MERGE, GATE_WORKFLOW: "Deploy", TARGET_URL: "http://stub.invalid" } });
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
  r = mog(`${JSON.stringify([c("first page")])}${JSON.stringify([c(block(SHA))])}`);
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
  r = mog(undefined, ["--no-snare"]);
  ok(r.code === 0 && r.merged && /--no-snare: the OWNER chose to merge PR #77 WITHOUT/.test(r.out) && !r.calls.some((x) => /issues\/77\/comments/.test(x)), "end to end: --no-snare merges without reading the block, and says so loudly");
  r = mog(undefined, ["dev", "--no-snare"]);
  ok(r.code === 0 && r.merged, "end to end: --no-snare also works after the branch argument");
  r = mog([c(block(OLD))], ["--no-snare"]);
  ok(r.code === 0 && r.merged, "end to end: --no-snare merges past a block for another SHA");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
