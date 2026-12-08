// The outside reviewer's pinned summary of the exact SHA merge-on-green.sh
// merges, read only on request (--outside-review).
//
// The reviewer keeps one pinned PR comment, posted from its app login and
// carrying a marker (both configuration: OUTSIDE_REVIEW_BOT and
// OUTSIDE_REVIEW_SUMMARY_MARKER, never written in the repo), and rewrites it on
// every review. Its footer names the commit it read:
//
//   <sub>Review N on this PR · `<7-char sha>` · requested ...</sub>
//
// and its first block is one of exactly two forms:
//
//   ✅ **No open security findings.**[ any further words]
//
// or
//
//   **To fix before merging** (N)
//
//   - 🟡 **MEDIUM** [title](link) (dash) `path:lines`
//   - 🔵 **LOW** title (dash) `path:lines`
//
// summaryVerdict(comments, sha, { bot, marker }) reads the PR's issue comments
// (the GitHub API shape: body, user.login) and decides:
//   - only comments by the configured login count, and the last one carrying
//     the marker is the summary;
//   - a summary naming another commit, or none at all, is "wait": the caller
//     keeps waiting for the summary of this SHA;
//   - the summary of this SHA passes only when it says "No open security
//     findings", holds no "To fix before merging" section and no Critical or
//     High mark anywhere. ANY item under "To fix before merging" refuses,
//     whatever its severity, and the refusal names the count and severities;
//   - a summary of this SHA that matches neither form exactly (both forms, a
//     header without its count, a count that differs from the items listed, an
//     item without a severity) is unreadable and refuses.
// It returns { state: "pass" | "refuse" | "wait", reason }. Nothing here reads
// the network.
//
// CLI: node scripts/lib/outside-review-summary.js <sha> <login> <marker> < comments.json
// (stdin is one JSON array of comments). Exit 0 and a one-line verdict when the
// summary passes; exit 1 and the reason when it refuses; exit 3 and the reason
// ("missing" or "stale (it names <sha>)") when the caller should keep waiting;
// exit 2 on bad usage or input.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SHA_RE = /^[0-9a-f]{40}$/;
const FOOTER_RE = /Review [0-9]+ on this PR · `([0-9a-f]{7,40})`/g;
const CLEAN_RE = /^✅ \*\*No open security findings\.\*\*(?:\s|$)/;
const TO_FIX_RE = /^\*\*To fix before merging\*\* \((\d+)\)$/;
const HEADER_LIKE_RE = /^(?:#+\s*)?[*_]*\s*to fix before merging\b/i;
const ITEM_RE = /^- (?:\S+ )?\*\*([A-Z]+)\*\*\s+\S/;
// The same Critical or High marks merge-on-green.sh's or_high reads in a
// review body: "**HIGH**" or "**Severity:** HIGH", anywhere in the summary.
const HIGH_RE = /\*\*Severity:\*\*\s*(CRITICAL|HIGH)(?:[^A-Za-z]|$)|\*\*(CRITICAL|HIGH)\*\*/i;
const MAX_BODY = 262144;

// One summary body: { head, clean: true } or { head, toFix: { count, severities } }
// when it parses, { head, error } when it does not (head is null when no footer
// names a commit).
export function parseSummary(body) {
  if (typeof body !== "string") return { head: null, error: "is not text" };
  const text = body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
  const heads = [...text.matchAll(FOOTER_RE)].map((m) => m[1]);
  const head = heads.length ? heads[heads.length - 1] : null;
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const cleanAt = lines.findIndex((l) => CLEAN_RE.test(l));
  // A header-shaped line only: prose that quotes the phrase is not a header.
  const isHeader = (l) => HEADER_LIKE_RE.test(l);
  const mentions = lines.filter(isHeader);
  const highMark = HIGH_RE.exec(text);
  const high = highMark ? (highMark[1] || highMark[2]).toUpperCase() : null;
  if (mentions.length === 0) {
    if (cleanAt < 0) return { head, error: "says neither \"No open security findings\" nor \"To fix before merging\"", high };
    if (high) return { head, error: `says "No open security findings" but carries a ${high} mark`, high };
    return { head, clean: true };
  }
  if (cleanAt >= 0) return { head, error: "says both \"No open security findings\" and \"To fix before merging\"", high };
  if (mentions.length !== 1) return { head, error: `names "To fix before merging" ${mentions.length} times (one header is read)`, high };
  const at = lines.findIndex(isHeader);
  const h = TO_FIX_RE.exec(lines[at]);
  if (!h) return { head, error: `has a "To fix before merging" line that does not read '**To fix before merging** (N)'`, high };
  const count = Number(h[1]);
  const severities = [];
  let bad = 0;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l === "") continue;
    if (!l.startsWith("- ")) break;
    const m = ITEM_RE.exec(l);
    if (m) severities.push(m[1]); else bad++;
  }
  const listed = severities.length + bad;
  if (count === 0) return { head, error: "has a \"To fix before merging\" header that counts 0 items", high };
  if (bad) return { head, toFix: { count, severities }, error: `lists ${bad} item(s) under "To fix before merging" with no readable severity`, high };
  if (listed !== count) return { head, toFix: { count, severities }, error: `counts ${count} item(s) under "To fix before merging" but lists ${listed}`, high };
  return { head, toFix: { count, severities }, high };
}

const tally = (severities) => {
  const order = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
  const n = new Map();
  for (const s of severities) n.set(s, (n.get(s) || 0) + 1);
  const keys = [...n.keys()].sort((a, b) => (order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 99 : order.indexOf(b)));
  return keys.map((k) => `${n.get(k)} ${k}`).join(", ");
};

export function summaryVerdict(comments, sha, { bot, marker } = {}) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) return { state: "refuse", reason: `the SHA to merge is not a full 40-character SHA ('${sha}')` };
  if (typeof bot !== "string" || !bot || typeof marker !== "string" || !marker) return { state: "refuse", reason: "the reviewer's login and summary marker are not configured" };
  if (!Array.isArray(comments)) return { state: "refuse", reason: "the PR's comments could not be read as a list" };
  const summaries = comments.filter((c) => c && typeof c === "object" && c.user && c.user.login === bot
    && typeof c.body === "string" && c.body.includes(marker));
  if (!summaries.length) return { state: "wait", reason: "missing" };
  const s = parseSummary(summaries[summaries.length - 1].body);
  if (!s.head) return { state: "wait", reason: "missing" };
  if (!sha.startsWith(s.head)) return { state: "wait", reason: `stale (it names ${s.head})` };
  const lead = `the outside review's summary of ${sha}`;
  const highNote = s.high ? "lists a Critical or High finding: " : "";
  if (s.toFix) {
    const what = `${s.toFix.count} item(s) under "To fix before merging"${s.toFix.severities.length ? ` (${tally(s.toFix.severities)})` : ""}`;
    if (s.error) return { state: "refuse", reason: `${lead} ${highNote}${what}, and it ${s.error}` };
    return { state: "refuse", reason: `${lead} ${highNote || "lists "}${what}` };
  }
  if (s.error) return { state: "refuse", reason: `${lead} ${highNote ? `${highNote}it ` : "is unreadable: it "}${s.error}` };
  return { state: "pass", reason: `${lead}: no open security findings, nothing to fix before merging` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [sha, bot, marker] = process.argv.slice(2);
  let comments;
  try { comments = JSON.parse(readFileSync(0, "utf8")); } catch {
    console.log("the PR's comments could not be parsed"); process.exit(2);
  }
  const v = summaryVerdict(comments, sha, { bot, marker });
  console.log(v.reason);
  process.exit(v.state === "pass" ? 0 : v.state === "wait" ? 3 : 1);
}
