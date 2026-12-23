// The five other reviews merge-on-green.sh requires on the exact SHA it merges.
//
// The batch gate (.claude/skills/batch/SKILL.md, step 5) runs six reviews.
// Snare has its own block (scripts/lib/snare-verdict.js). The other five are
// recorded together, as a PR comment holding their verdicts and counts only,
// never a finding:
//
//   REVIEWS-SUMMARY-BEGIN
//   Head: <40-hex sha>
//   Devil: SHIP | To fix before merging: 0
//   Money and security: SHIP | To fix before merging: 0
//   Copy rules: SHIP | To fix before merging: 0
//   Performance and operations: SHIP | To fix before merging: 0
//   Merge integrity: SHIP | To fix before merging: 0
//   REVIEWS-SUMMARY-END
//
// requiredReviewsVerdict(comments, sha) reads the PR's issue comments under
// the Snare gate's rules: only the repository's owner, a member or a
// collaborator counts; blocks naming another SHA are skipped; the newest
// remaining block decides, and one whose Head cannot be read counts as a block
// for this SHA. The deciding block must name every review exactly once, each
// reading SHIP with 0 to fix, and hold nothing else. It returns { ok, reason },
// and a refusal names the reviews that are missing or not clean.
//
// The reading fails closed, as Snare's does: a later comment from a trusted
// commenter that quotes the block or names a marker, and a block with a blank
// line inside, count as a block that does not pass, so a newer verdict is never
// skipped for an older clean one. The refusal says which it was and what to
// do: post the block again in a new comment.
//
// The block is a record the operator posts: it makes a skipped review stop the
// merge, and does not prove a review was done well.
//
// `posted` is whether the PR carries a reviews block from a trusted commenter
// at all, for any head and in any state. The owner's override in
// merge-on-green.sh (--no-reviews) sets aside one refusal only, the PR with
// none (`posted: false`): a block that is there is always read, so a block
// that does not pass, or one that names another head, refuses under it too.
//
// CLI: node scripts/lib/required-reviews.js <sha> < comments.json
// Exit 0 when the gate passes, 1 when it refuses, 2 on unreadable input, and 3
// when it refuses because the PR carries no trusted reviews block at all (the
// refusal the override may set aside; every other caller reads it as a refusal).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SNARE_TRUSTED_ASSOCIATIONS } from "./snare-verdict.js";

export const REQUIRED_REVIEWS = Object.freeze(["Devil", "Money and security", "Copy rules", "Performance and operations", "Merge integrity"]);
const BEGIN = "REVIEWS-SUMMARY-BEGIN";
const END = "REVIEWS-SUMMARY-END";
const SHA_RE = /^[0-9a-f]{40}$/;
const HEAD_RE = /^Head: ([0-9a-f]{40})$/;
const LINE_RE = /^([A-Za-z ]+): (SHIP|SHIP AFTER FIXES|DO NOT SHIP) \| To fix before merging: (\d+)$/;
const MAX_BODY = 65536;

/** One comment's block: { head, problems } (problems empty when every review
 *  is there and clean), or null when the comment holds no marker. `head` is
 *  null when no Head line can be read. */
export function parseReviewsBlock(body) {
  if (typeof body !== "string" || (!body.includes(BEGIN) && !body.includes(END))) return null;
  const lines = body.slice(0, MAX_BODY).split(/\r?\n/).map((l) => l.trim());
  const guess = lines.map((l) => /^Head:\s*([0-9a-fA-F]{7,40})\s*$/.exec(l)).find(Boolean);
  const loose = guess ? guess[1].toLowerCase() : null;
  const count = (mark) => lines.filter((l) => l === mark).length;
  const b = lines.indexOf(BEGIN), e = lines.indexOf(END);
  if (count(BEGIN) !== 1 || count(END) !== 1 || e < b) return { head: loose, problems: [`it does not hold one begin marker followed by one end marker${count(BEGIN) + count(END) === 0 ? " (it quotes or names a marker without holding a block; any comment that does is read as one, so post the block again in a new comment)" : ""}`] };
  const inner = lines.slice(b + 1, e);
  const h = HEAD_RE.exec(inner[0] || "");
  if (!h) return { head: loose, problems: ["it has no Head line naming a full lowercase 40-character SHA"] };
  const problems = [], seen = new Map();
  for (const line of inner.slice(1)) {
    const m = LINE_RE.exec(line);
    if (line === "") { problems.push("it holds a blank line (the block is its lines and nothing between them)"); continue; }
    if (!m || !REQUIRED_REVIEWS.includes(m[1])) { problems.push("it holds a line that is not '<review>: SHIP | To fix before merging: 0'"); continue; }
    if (seen.has(m[1])) problems.push(`${m[1]} is listed twice`);
    seen.set(m[1], true);
    if (m[2] !== "SHIP" || Number(m[3]) !== 0) problems.push(`${m[1]} reads ${m[2]}, to fix before merging: ${m[3]}`);
  }
  for (const name of REQUIRED_REVIEWS) if (!seen.has(name)) problems.push(`${name} is missing`);
  return { head: h[1], problems: [...new Set(problems)] };
}

export function requiredReviewsVerdict(comments, sha) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) return { ok: false, posted: null, reason: `the SHA to merge is not a full 40-character SHA ('${sha}')` };
  if (!Array.isArray(comments)) return { ok: false, posted: null, reason: "the PR's comments could not be read as a list" };
  const all = [];
  comments.forEach((c, i) => {
    const block = c && typeof c === "object" ? parseReviewsBlock(c.body) : null;
    if (block) all.push({ ...block, i, id: c.id, at: typeof c.created_at === "string" ? c.created_at : "", trusted: SNARE_TRUSTED_ASSOCIATIONS.includes(c.author_association) });
  });
  const trusted = all.filter((x) => x.trusted);
  const ignored = all.length - trusted.length;
  const note = ignored ? ` (${ignored} block(s) from commenters outside the repository's owner, members and collaborators were ignored)` : "";
  trusted.sort((x, y) => (x.at === y.at ? y.i - x.i : x.at < y.at ? 1 : -1));
  const deciding = trusted.find((x) => x.head === null || x.head === sha || (x.problems.length && sha.startsWith(x.head)));
  if (!deciding) {
    const others = [...new Set(trusted.map((x) => x.head))];
    const why = others.length ? `no reviews block names ${sha}; the posted block(s) name ${others.join(", ")}` : "no reviews block was posted on the PR";
    return { ok: false, posted: trusted.length > 0, reason: `${why}; missing: ${REQUIRED_REVIEWS.join(", ")}${note}` };
  }
  const where = deciding.id != null ? `comment ${deciding.id}` : "the newest block";
  if (deciding.problems.length) return { ok: false, posted: true, reason: `the newest reviews block for ${sha} (${where}) does not pass: ${deciding.problems.join("; ")}${note}` };
  return { ok: true, posted: true, reason: `reviews block for ${sha} (${where}): ${REQUIRED_REVIEWS.join(", ")} all read SHIP with nothing to fix${note}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let comments;
  try { comments = JSON.parse(readFileSync(0, "utf8")); } catch {
    console.log("REQUIRED REVIEWS: the PR's comments could not be parsed"); process.exit(2);
  }
  const v = requiredReviewsVerdict(comments, process.argv[2]);
  console.log(v.ok ? v.reason : `REQUIRED REVIEWS: ${v.reason}`);
  process.exit(v.ok ? 0 : v.posted === false ? 3 : 1);
}
