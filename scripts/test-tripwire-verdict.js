// merge-on-green.sh merges only on a clean Tripwire block posted for the exact
// SHA it merges (scripts/lib/tripwire-verdict.js). Offline: the verdict unit is
// called directly, then the real merge-on-green.sh runs end to end against
// stubbed gh, curl and sleep in a temp dir (no network, no GitHub). Strix's
// own wait is covered by scripts/test-sync-dev-branch.js; here it is skipped
// with --no-strix so each case reads the Tripwire gate alone.
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, copyFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tripwireVerdict, parseTripwireBlock } from "./lib/tripwire-verdict.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SHA = "a".repeat(40), OLD = "b".repeat(40), MERGE = "c".repeat(40);
const block = (head, counts = [0, 0, 0, 0, 0]) => `TRIPWIRE-SUMMARY-BEGIN\nHead: ${head}\nTripwire: ${counts[0]} critical, ${counts[1]} high, ${counts[2]} medium, ${counts[3]} low | To fix before merging: ${counts[4]}\nTRIPWIRE-SUMMARY-END`;
let nextId = 100;
const c = (body, { assoc = "MEMBER", at = "2026-12-07T10:00:00Z" } = {}) => ({ id: nextId++, body, author_association: assoc, created_at: at, user: { login: "someone" } });

// ---- the verdict unit ----
{
  let v = tripwireVerdict([c(block(SHA))], SHA);
  ok(v.ok && /0 critical, 0 high, 0 medium, 0 low, to fix before merging: 0/.test(v.reason), "a clean block for the SHA from a member is accepted");
  for (const assoc of ["OWNER", "COLLABORATOR"]) ok(tripwireVerdict([c(block(SHA), { assoc })], SHA).ok, `a clean block from ${assoc} is accepted`);
  ok(tripwireVerdict([c("Ran it on the final head:\n\n```\n" + block(SHA) + "\n```\n")], SHA).ok, "a block inside a code fence with prose around it is accepted");
  ok(tripwireVerdict([c(block(SHA).replace(/\n/g, "\r\n"))], SHA).ok, "a block with CRLF line ends is accepted");

  v = tripwireVerdict([c(block(OLD))], SHA);
  ok(!v.ok && v.reason.includes(`no Tripwire block names ${SHA}`) && v.reason.includes(OLD), "a block for another SHA is refused and names the SHA it holds");
  v = tripwireVerdict([], SHA);
  ok(!v.ok && /no Tripwire block was posted/.test(v.reason), "no block at all is refused");
  v = tripwireVerdict([c("LGTM")], SHA);
  ok(!v.ok && /no Tripwire block was posted/.test(v.reason), "comments without a block are refused as no block");

  for (const [i, counts] of [[0, [1, 0, 0, 0, 1]], [1, [0, 1, 0, 0, 1]], [2, [0, 0, 1, 0, 1]], [3, [0, 0, 0, 1, 0]], [4, [0, 0, 0, 0, 1]]]) {
    v = tripwireVerdict([c(block(SHA, counts))], SHA);
    ok(!v.ok && /reads \d+ critical/.test(v.reason), `a block with a nonzero count is refused (position ${i}: ${counts.join(",")})`);
  }

  const malformed = [
    ["a short Head", block(SHA).replace(`Head: ${SHA}`, `Head: ${SHA.slice(0, 7)}`)],
    ["an uppercase Head", block("A".repeat(40))],
    ["a counts line with a word changed", block(SHA).replace("To fix before merging", "To fix")],
    ["a counts line with a negative", block(SHA).replace("0 high", "-0 high")],
    ["the findings list left in", block(SHA).replace("\nTRIPWIRE-SUMMARY-END", "\nnone\nTRIPWIRE-SUMMARY-END")],
    ["no end marker", block(SHA).replace("\nTRIPWIRE-SUMMARY-END", "")],
    ["two blocks in one comment", `${block(SHA)}\n${block(SHA)}`],
    ["markers in the wrong order", `TRIPWIRE-SUMMARY-END\nHead: ${SHA}\nTripwire: 0 critical, 0 high, 0 medium, 0 low | To fix before merging: 0\nTRIPWIRE-SUMMARY-BEGIN`],
    ["no Head line", "TRIPWIRE-SUMMARY-BEGIN\nTripwire: 0 critical, 0 high, 0 medium, 0 low | To fix before merging: 0\nTRIPWIRE-SUMMARY-END"],
  ];
  for (const [what, body] of malformed) {
    v = tripwireVerdict([c(body)], SHA);
    ok(!v.ok, `a malformed block is refused: ${what} (${v.reason})`);
  }
  v = tripwireVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c("TRIPWIRE-SUMMARY-BEGIN\nsomething else\nTRIPWIRE-SUMMARY-END", { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(!v.ok && /malformed/.test(v.reason), "a newer malformed block with no readable Head refuses even beside an older clean one");
  ok(parseTripwireBlock("no markers here") === null && parseTripwireBlock(undefined) === null, "a comment without markers holds no block");

  // Outside commenters cannot satisfy the gate, and cannot block it either.
  for (const assoc of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", null, "member"]) {
    v = tripwireVerdict([c(block(SHA), { assoc })], SHA);
    ok(!v.ok && /ignored/.test(v.reason), `a clean block from a non-member (${assoc}) is ignored`);
  }
  v = tripwireVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(SHA, [0, 2, 0, 0, 2]), { assoc: "NONE", at: "2026-12-07T11:00:00Z" })], SHA);
  ok(v.ok, "a newer block from a non-member does not override a member's clean block");

  // The newest block for the SHA decides.
  v = tripwireVerdict([c(block(SHA, [0, 1, 0, 0, 1]), { at: "2026-12-07T09:00:00Z" }), c(block(SHA), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(v.ok, "newest wins: a clean block after a failing one passes");
  v = tripwireVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(SHA, [0, 1, 0, 0, 1]), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(!v.ok, "newest wins: a failing block after a clean one refuses");
  v = tripwireVerdict([c(block(SHA, [0, 1, 0, 0, 1]), { at: "2026-12-07T10:00:00Z" }), c(block(SHA), { at: "2026-12-07T09:00:00Z" })], SHA);
  ok(!v.ok, "newest wins by created_at, not by list order");
  v = tripwireVerdict([c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(OLD, [3, 3, 3, 3, 9]), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(v.ok, "a newer block for another SHA does not displace the block for this SHA");
  v = tripwireVerdict([c(block(OLD), { at: "2026-12-07T10:00:00Z" })], SHA);
  ok(!v.ok, "a clean block for an older SHA does not count for the head");

  ok(!tripwireVerdict([c(block(SHA))], "abc").ok && !tripwireVerdict("not a list", SHA).ok, "a bad SHA or a non-list input is refused");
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
  if (j.includes("statusCheckRollup")) out("CodeQL=SUCCESS");
  if (j.includes("mergeCommit")) out(fs.existsSync(path.join(D, "merged")) ? process.env.STUB_MERGE : "");
}
if (a[0] === "pr" && a[1] === "ready") out("");
if (a[0] === "pr" && a[1] === "merge") { fs.writeFileSync(path.join(D, "merged"), j); out("merged"); }
if (a[0] === "run" && a[1] === "list") out(j.includes("--branch main") ? "222" : "111");
if (a[0] === "run" && a[1] === "watch") process.exit(0);
if (a[0] === "run" && a[1] === "view") out("test-unit=success");
if (a[0] === "api" && a[1].endsWith("/rules/branches/main")) out("CodeQL");
if (a[0] === "api" && /\\/issues\\/\\d+\\/comments\\?per_page=100$/.test(a[1]) && a.includes("--paginate")) {
  // The Nth read serves comments.N when the case wrote one (a block posted
  // during the wait), else comments.
  const nf = path.join(D, "reads"), n = (fs.existsSync(nf) ? Number(fs.readFileSync(nf, "utf8")) : 0) + 1;
  fs.writeFileSync(nf, String(n));
  const p = fs.existsSync(path.join(D, "comments." + n)) ? path.join(D, "comments." + n) : path.join(D, "comments");
  if (!fs.existsSync(p)) process.exit(1);
  out(fs.readFileSync(p, "utf8"));
}
process.stderr.write("stub gh: unexpected " + j + "\\n"); process.exit(2);
`;
const CURL = `#!/bin/sh
case "$*" in *gateway-status*) echo '{"ledgerDeadLetter":{"status":"ok"}}' ;; *health*) echo '{"build":"${MERGE.slice(0, 7)}"}' ;; esac
`;
function mog(comments, args = ["--no-strix"], later = {}) {
  const root = mkdtempSync(join(tmpdir(), "a402-tw-")), bin = join(root, "bin"), stubs = join(root, "stub"), cwd = join(root, "repo");
  for (const d of [bin, stubs, join(cwd, "scripts", "lib")]) mkdirSync(d, { recursive: true });
  copyFileSync(fileURLToPath(new URL("./merge-on-green.sh", import.meta.url)), join(cwd, "scripts", "merge-on-green.sh"));
  copyFileSync(fileURLToPath(new URL("./lib/tripwire-verdict.js", import.meta.url)), join(cwd, "scripts", "lib", "tripwire-verdict.js"));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(cwd, "scripts", "sync-dev-branch.sh"), "echo dev-sync-stub\n");
  for (const [n, body] of [["gh", GH], ["curl", CURL], ["sleep", "#!/bin/sh\n"]]) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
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
  ok(r.code === 0 && r.merged && /Tripwire's block for a{40}/.test(r.out), `end to end: a clean member block for the head merges (exit ${r.code})`);
  ok(r.calls.find((x) => x.startsWith("pr merge"))?.includes(`--match-head-commit ${SHA}`), "end to end: the merge stays pinned to the tested SHA");
  r = mog(`${JSON.stringify([c("first page")])}${JSON.stringify([c(block(SHA))])}`);
  ok(r.code === 0 && r.merged, "end to end: a block on the second page of comments is read");
  r = mog([c(block(OLD))]);
  ok(r.code === 1 && !r.merged && /no Tripwire block names a{40}/.test(r.out) && /--no-tripwire/.test(r.out), "end to end: a block for another SHA refuses and names the override");
  r = mog([c(block(SHA, [0, 1, 0, 0, 1]))]);
  ok(r.code === 1 && !r.merged && /reads 0 critical, 1 high/.test(r.out), "end to end: nonzero counts refuse");
  r = mog([c(block(SHA).replace("Head:", "Head "))]);
  ok(r.code === 1 && !r.merged, "end to end: a malformed block refuses");
  r = mog([c(block(SHA), { assoc: "NONE" })]);
  ok(r.code === 1 && !r.merged && /ignored/.test(r.out), "end to end: a non-member's clean block is ignored and refuses");
  r = mog([c(block(SHA, [1, 0, 0, 0, 1]), { at: "2026-12-07T09:00:00Z" }), c(block(SHA), { at: "2026-12-07T10:00:00Z" })]);
  ok(r.code === 0 && r.merged, "end to end: newest wins");
  r = mog([]);
  ok(r.code === 1 && !r.merged && /no Tripwire block was posted/.test(r.out), "end to end: no block refuses");
  r = mog(undefined);
  ok(r.code === 1 && !r.merged && /could not be read/.test(r.out), "end to end: a failed comments read refuses");
  r = mog("not json");
  ok(r.code === 1 && !r.merged && /could not be read/.test(r.out), "end to end: an unparsable comments read refuses");
  // A block for the same SHA posted during the wait is read again right before the merge.
  r = mog([c(block(SHA), { at: "2026-12-07T09:00:00Z" })], ["--no-strix"], { 2: [c(block(SHA), { at: "2026-12-07T09:00:00Z" }), c(block(SHA, [0, 0, 1, 0, 1]), { at: "2026-12-07T10:00:00Z" })] });
  ok(r.code === 1 && !r.merged && /re-reading Tripwire's block/.test(r.out) && /reads 0 critical, 0 high, 1 medium/.test(r.out) && r.calls.filter((x) => /issues\/77\/comments/.test(x)).length === 2, `end to end: a non-clean block for the same SHA posted during the wait refuses the merge (exit ${r.code})`);
  r = mog([c(block(SHA))]);
  ok(r.calls.filter((x) => /issues\/77\/comments\?per_page=100/.test(x)).length === 2, "end to end: the block is read twice, 100 comments per page, before the merge");
  r = mog(undefined, ["--no-strix", "--no-tripwire"]);
  ok(r.code === 0 && r.merged && /--no-tripwire: the OWNER chose to merge PR #77 WITHOUT/.test(r.out) && !r.calls.some((x) => /issues\/77\/comments/.test(x)), "end to end: --no-tripwire merges without reading the block, and says so loudly");
  r = mog(undefined, ["dev", "--no-tripwire", "--no-strix"]);
  ok(r.code === 0 && r.merged, "end to end: --no-tripwire also works after the branch argument");
  r = mog([c(block(OLD))], ["--no-tripwire", "--no-strix"]);
  ok(r.code === 0 && r.merged, "end to end: --no-tripwire merges past a block for another SHA");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
