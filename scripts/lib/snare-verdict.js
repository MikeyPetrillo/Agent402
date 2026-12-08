// Snare's verdict on the exact SHA merge-on-green.sh merges.
//
// Snare (.claude/agents/snare-reviewer.md) is a local, read-only reviewer
// whose report ends in a fixed summary block. The batch operator posts only the
// counts part of that block as a PR comment (never the findings list, so no
// unfixed finding is ever published):
//
//   SNARE-SUMMARY-BEGIN
//   Head: <40-hex sha>
//   Snare: N critical, N high, N medium, N low | To fix before merging: N
//   SNARE-SUMMARY-END
//
// snareVerdict(comments, sha) reads the PR's issue comments (the GitHub API
// shape: body, author_association, created_at) and decides:
//   - only comments whose author_association is OWNER, MEMBER or COLLABORATOR
//     count, so an outside commenter cannot satisfy the gate;
//   - blocks naming another SHA are skipped; the newest remaining block decides,
//     and a block whose Head cannot be read counts as a block for this SHA, so a
//     newer malformed block refuses rather than letting an older clean one stand;
//   - the deciding block must hold exactly the four lines above, name the SHA,
//     and read 0 for every count and "To fix before merging: 0".
// It returns { ok, reason }. Nothing here reads the network.
//
// CLI: node scripts/lib/snare-verdict.js <sha> < comments.json
// (stdin is one JSON array of comments). Exit 0 and a one-line verdict when the
// gate passes; exit 1 and the reason otherwise; exit 2 on bad usage or input.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SNARE_TRUSTED_ASSOCIATIONS = Object.freeze(["OWNER", "MEMBER", "COLLABORATOR"]);
const BEGIN = "SNARE-SUMMARY-BEGIN";
const END = "SNARE-SUMMARY-END";
const SHA_RE = /^[0-9a-f]{40}$/;
const HEAD_RE = /^Head: ([0-9a-f]{40})$/;
const COUNTS_RE = /^Snare: (\d+) critical, (\d+) high, (\d+) medium, (\d+) low \| To fix before merging: (\d+)$/;
const MAX_BODY = 65536;

// One comment's block: { head, counts } when it parses exactly, { head, error }
// when it does not (head is null when no Head line can be read), or null when
// the comment holds no Snare marker at all.
export function parseSnareBlock(body) {
  if (typeof body !== "string" || (!body.includes(BEGIN) && !body.includes(END))) return null;
  const text = body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const headGuess = (() => {
    for (const l of lines) { const m = /^Head:\s*([0-9a-fA-F]{7,40})\s*$/.exec(l); if (m) return m[1].toLowerCase(); }
    return null;
  })();
  const begins = lines.reduce((n, l) => n + (l === BEGIN ? 1 : 0), 0);
  const ends = lines.reduce((n, l) => n + (l === END ? 1 : 0), 0);
  if (begins !== 1 || ends !== 1) return { head: headGuess, error: `holds ${begins} begin and ${ends} end marker lines (exactly one of each is read)` };
  const b = lines.indexOf(BEGIN), e = lines.indexOf(END);
  const inner = lines.slice(b + 1, e);
  if (e < b || inner.length !== 2) return { head: headGuess, error: "does not hold exactly a Head line and a Snare counts line between its markers" };
  const h = HEAD_RE.exec(inner[0]);
  if (!h) return { head: headGuess, error: "has no Head line naming a full lowercase 40-character SHA" };
  const c = COUNTS_RE.exec(inner[1]);
  if (!c) return { head: h[1], error: "has a counts line that does not read 'Snare: N critical, N high, N medium, N low | To fix before merging: N'" };
  const [critical, high, medium, low, toFix] = c.slice(1).map((n) => Number(n));
  return { head: h[1], counts: { critical, high, medium, low, toFix } };
}

export function snareVerdict(comments, sha) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) return { ok: false, reason: `the SHA to merge is not a full 40-character SHA ('${sha}')` };
  if (!Array.isArray(comments)) return { ok: false, reason: "the PR's comments could not be read as a list" };
  const blocks = [];
  comments.forEach((c, i) => {
    if (!c || typeof c !== "object") return;
    const block = parseSnareBlock(c.body);
    if (!block) return;
    const trusted = SNARE_TRUSTED_ASSOCIATIONS.includes(c.author_association);
    blocks.push({ ...block, trusted, at: typeof c.created_at === "string" ? c.created_at : "", i, id: c.id });
  });
  const trusted = blocks.filter((b) => b.trusted);
  const ignored = blocks.length - trusted.length;
  const note = ignored ? ` (${ignored} block(s) from commenters outside the repository's owner, members and collaborators were ignored)` : "";
  // Newest first: created_at, then list order (the API lists oldest first).
  trusted.sort((a, b) => (a.at === b.at ? b.i - a.i : a.at < b.at ? 1 : -1));
  const deciding = trusted.find((b) => b.head === null || b.head === sha || (b.error && sha.startsWith(b.head)));
  if (!deciding) {
    const others = [...new Set(trusted.map((b) => b.head))];
    if (others.length) return { ok: false, reason: `no Snare block names ${sha}; the posted block(s) name ${others.join(", ")}${note}` };
    return { ok: false, reason: `no Snare block was posted on the PR${note}` };
  }
  const where = deciding.id != null ? `comment ${deciding.id}` : "the newest block";
  if (deciding.error) return { ok: false, reason: `the newest Snare block for ${sha} (${where}) is malformed: it ${deciding.error}${note}` };
  const { critical, high, medium, low, toFix } = deciding.counts;
  const summary = `${critical} critical, ${high} high, ${medium} medium, ${low} low, to fix before merging: ${toFix}`;
  if (critical || high || medium || low || toFix) return { ok: false, reason: `Snare's block for ${sha} (${where}) reads ${summary}${note}` };
  return { ok: true, reason: `Snare's block for ${sha} (${where}): ${summary}${note}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const sha = process.argv[2];
  let comments;
  try { comments = JSON.parse(readFileSync(0, "utf8")); } catch {
    console.log("SNARE: the PR's comments could not be parsed"); process.exit(2);
  }
  const v = snareVerdict(comments, sha);
  console.log(v.ok ? v.reason : `SNARE: ${v.reason}`);
  process.exit(v.ok ? 0 : 1);
}
