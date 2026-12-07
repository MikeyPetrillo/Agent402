// merge-on-green.sh merges only when the outside reviewer's (Strix) pinned
// summary of the exact SHA it merges lists nothing under "To fix before
// merging", whatever the severity (scripts/lib/strix-summary.js). Offline: the
// verdict unit and its CLI are run on fixture comments shaped like the
// summaries Strix posts on this repository's PRs. The script's wait loop runs
// end to end against stubbed gh in scripts/test-sync-dev-branch.js.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { strixSummaryVerdict, parseStrixSummary, STRIX_BOT, STRIX_MARKER } from "./lib/strix-summary.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SHA = "a".repeat(40), OLD = "b".repeat(40);
const footer = (sha) => `<sub>Fixed the findings? [re-run the review](https://example.invalid/rerun), or tag \`@strix-security\` in a PR comment to run a fresh review.</sub>\n\n<sub>Review 3 on this PR · \`${sha.slice(0, 7)}\` · requested <relative-time datetime="2026-12-07T10:00:00.000Z">Dec 7 10:00 UTC</relative-time> on a new commit</sub>\n\n---\n*Reviewed by Strix*`;
const summary = (sha, first, rest = "**PR summary:** A batch.\n\n<details>\n<summary>Review summary</summary>\n\nRead the diff.\n\n</details>") =>
  `${STRIX_MARKER}\n## Strix Security Review\n\n${first}\n\n${rest}\n\n${footer(sha)}`;
const item = (sev, emoji, title) => `- ${emoji} **${sev}** [${title}](https://example.invalid/pull/1#discussion_r1) \u2014 \`src/x.js:1-2\``;
const toFix = (...items) => `**To fix before merging** (${items.length})\n\n${items.join("\n")}`;
const bot = (body) => ({ id: 1, body, user: { login: STRIX_BOT, type: "Bot" }, created_at: "2026-12-07T10:00:00Z" });

// Fixture: a clean summary, the form Strix posts when nothing is open.
const CLEAN = summary(SHA, "✅ **No open security findings.**");
// Fixture: clean after earlier findings were fixed (the same line, more words).
const CLEAN_RESOLVED = summary(SHA, "✅ **No open security findings.** All previously reported findings have been resolved.",
  "**PR summary:** A batch.\n\n<details>\n<summary>Review history (2)</summary>\n\n- **Review 2** · `aaaaaaa` · Fixed 1\n- **Review 1** · `bbbbbbb` · Found 1 Medium Vulnerability\n\n</details>");
// Fixture: one MEDIUM under "To fix before merging" (the shape that once merged past the old rule).
const MEDIUM_ONLY = summary(SHA, toFix(item("MEDIUM", "🟡", "Credits screen covers only EVM addresses")),
  "<details>\n<summary>Details for findings outside the PR diff</summary>\n\n### 🟡 Credits screen\n\n**Severity:** MEDIUM\n\n</details>");
// Fixture: LOW items only.
const LOW_ONLY = summary(SHA, toFix(item("LOW", "🔵", "Shared admission key"), item("LOW", "🔵", "No dispatch scope")));
// Fixture: a HIGH beside a MEDIUM and a LOW.
const HIGH_MIX = summary(SHA, toFix(item("HIGH", "🟠", "Key leak"), item("MEDIUM", "🟡", "Cap bypass"), item("LOW", "🔵", "Log line")));
// Fixture: a CRITICAL alone.
const CRITICAL = summary(SHA, toFix(item("CRITICAL", "🔴", "Settles twice")));
// Fixture: an item without an emoji still reads by its bold severity.
const NO_EMOJI = summary(SHA, toFix("- **MEDIUM** Title \u2014 `src/x.js:1`"));

// ---- the parser ----
{
  let p = parseStrixSummary(CLEAN);
  ok(p.clean && p.head === SHA.slice(0, 7) && !p.error, "clean: the summary parses clean and names its commit");
  ok(parseStrixSummary(CLEAN_RESOLVED).clean, "clean: the 'all previously reported findings resolved' form parses clean (its history names Medium in prose only)");
  p = parseStrixSummary(MEDIUM_ONLY);
  ok(p.toFix?.count === 1 && p.toFix.severities.join() === "MEDIUM" && !p.error && !p.high, "medium-only: one MEDIUM item read, no Critical or High mark");
  p = parseStrixSummary(HIGH_MIX);
  ok(p.toFix?.count === 3 && p.toFix.severities.join() === "HIGH,MEDIUM,LOW" && p.high === "HIGH", "high: three items read in order, and the High mark is seen");
  ok(parseStrixSummary(NO_EMOJI).toFix?.severities.join() === "MEDIUM", "an item without an emoji reads by its bold severity");
  ok(parseStrixSummary(CLEAN.replace(/\n/g, "\r\n")).clean, "CRLF line ends parse the same");
  ok(parseStrixSummary(summary(SHA, "✅ **No open security findings.**", "**PR summary:** Makes the helper refuse on any To fix before merging item.")).clean,
    "a PR summary that quotes the phrase in prose is not a header");
}

// ---- the verdict ----
{
  let v = strixSummaryVerdict([bot(CLEAN)], SHA);
  ok(v.state === "pass" && /no open security findings/.test(v.reason), `clean: passes (${v.reason})`);
  ok(strixSummaryVerdict([bot(CLEAN_RESOLVED)], SHA).state === "pass", "clean (resolved form): passes");

  v = strixSummaryVerdict([bot(MEDIUM_ONLY)], SHA);
  ok(v.state === "refuse" && v.reason.includes(SHA) && /lists 1 item\(s\) under "To fix before merging" \(1 MEDIUM\)/.test(v.reason) && !/Critical or High/.test(v.reason), `medium-only: refuses, naming the count and severity (${v.reason})`);
  v = strixSummaryVerdict([bot(LOW_ONLY)], SHA);
  ok(v.state === "refuse" && /2 item\(s\) under "To fix before merging" \(2 LOW\)/.test(v.reason), `low-only: refuses, naming the count and severity (${v.reason})`);
  v = strixSummaryVerdict([bot(HIGH_MIX)], SHA);
  ok(v.state === "refuse" && /lists a Critical or High finding: 3 item\(s\) under "To fix before merging" \(1 HIGH, 1 MEDIUM, 1 LOW\)/.test(v.reason), `high: refuses as Critical or High, naming every severity (${v.reason})`);
  v = strixSummaryVerdict([bot(CRITICAL)], SHA);
  ok(v.state === "refuse" && /Critical or High/.test(v.reason) && /1 CRITICAL/.test(v.reason), "critical: refuses");

  // Malformed: a summary of this SHA in neither known form refuses, never passes.
  const malformed = [
    ["neither form", summary(SHA, "Some findings below.")],
    ["both forms", summary(SHA, `✅ **No open security findings.**\n\n${toFix(item("LOW", "🔵", "x"))}`)],
    ["a header without its count", summary(SHA, `**To fix before merging**\n\n${item("MEDIUM", "🟡", "x")}`)],
    ["a header that counts 0", summary(SHA, "**To fix before merging** (0)")],
    ["a count above the items listed", summary(SHA, `**To fix before merging** (3)\n\n${item("MEDIUM", "🟡", "x")}`)],
    ["a count below the items listed", summary(SHA, `**To fix before merging** (1)\n\n${item("MEDIUM", "🟡", "x")}\n${item("LOW", "🔵", "y")}`)],
    ["an item with no severity", summary(SHA, "**To fix before merging** (1)\n\n- something to fix")],
    ["a heading-styled header", summary(SHA, `### To fix before merging (1)\n\n${item("LOW", "🔵", "x")}`)],
    ["two headers", summary(SHA, `${toFix(item("LOW", "🔵", "x"))}\n\n${toFix(item("LOW", "🔵", "y"))}`)],
    ["a clean line beside a High mark", summary(SHA, "✅ **No open security findings.**", "**Severity:** HIGH")],
    ["an empty body with a footer", `${STRIX_MARKER}\n\n${footer(SHA)}`],
  ];
  for (const [what, body] of malformed) {
    v = strixSummaryVerdict([bot(body)], SHA);
    ok(v.state === "refuse" && v.reason.includes(SHA), `malformed: ${what} refuses (${v.reason})`);
  }
  v = strixSummaryVerdict([bot(summary(SHA, `**To fix before merging** (2)\n\n${item("MEDIUM", "🟡", "x")}`))], SHA);
  ok(/1 MEDIUM/.test(v.reason) && /counts 2/.test(v.reason), "malformed with items still names what it could read");

  // Stale SHA and a missing summary keep the caller waiting.
  v = strixSummaryVerdict([bot(summary(OLD, "✅ **No open security findings.**"))], SHA);
  ok(v.state === "wait" && v.reason === `stale (it names ${OLD.slice(0, 7)})`, `stale SHA: a clean summary of an older commit waits (${v.reason})`);
  v = strixSummaryVerdict([bot(summary(OLD, toFix(item("HIGH", "🟠", "x"))))], SHA);
  ok(v.state === "wait", "stale SHA: a findings summary of an older commit is not this head's verdict");
  ok(strixSummaryVerdict([], SHA).state === "wait" && strixSummaryVerdict([], SHA).reason === "missing", "no summary: waits as missing");
  ok(strixSummaryVerdict([bot("LGTM")], SHA).state === "wait", "a Strix comment without the marker is not the summary");
  ok(strixSummaryVerdict([bot(`${STRIX_MARKER}\n✅ **No open security findings.**`)], SHA).reason === "missing", "a summary with no footer names no commit: waits as missing");
  v = strixSummaryVerdict([bot(MEDIUM_ONLY), bot(CLEAN)], SHA);
  ok(v.state === "pass", "the last summary decides (Strix rewrites its one pinned comment)");
  v = strixSummaryVerdict([bot(CLEAN), bot(MEDIUM_ONLY)], SHA);
  ok(v.state === "refuse", "the last summary decides: a newer one with an item refuses");
  ok(strixSummaryVerdict([bot(summary("aaaaaab".padEnd(40, "0"), "✅ **No open security findings.**"))], SHA).state === "wait", "a footer commit that is not a prefix of the head waits");

  // Untrusted author: only strix-security[bot] counts, either way.
  for (const login of ["strix-security", "strix-security[bot] ", "someone", "Strix-Security[bot]"]) {
    v = strixSummaryVerdict([{ ...bot(CLEAN), user: { login } }], SHA);
    ok(v.state === "wait" && v.reason === "missing", `untrusted author: a clean summary from '${login}' is ignored`);
  }
  v = strixSummaryVerdict([bot(CLEAN), { ...bot(MEDIUM_ONLY), user: { login: "someone" } }], SHA);
  ok(v.state === "pass", "untrusted author: a newer findings summary from another account does not displace Strix's");
  ok(strixSummaryVerdict([{ body: CLEAN }], SHA).state === "wait", "a comment with no user is ignored");

  ok(strixSummaryVerdict([bot(CLEAN)], "abc").state === "refuse", "a short SHA to merge refuses");
  ok(strixSummaryVerdict({}, SHA).state === "refuse", "comments that are not a list refuse");
}

// ---- the CLI the shell runs ----
{
  const cli = (sha, input) => {
    try { return { code: 0, out: execFileSync(process.execPath, [fileURLToPath(new URL("./lib/strix-summary.js", import.meta.url)), sha], { input, encoding: "utf8" }) }; }
    catch (e) { return { code: e.status, out: e.stdout }; }
  };
  let r = cli(SHA, JSON.stringify([bot(CLEAN)]));
  ok(r.code === 0 && /no open security findings/.test(r.out), "cli: clean exits 0");
  r = cli(SHA, JSON.stringify([bot(MEDIUM_ONLY)]));
  ok(r.code === 1 && /1 MEDIUM/.test(r.out), "cli: medium-only exits 1 naming it");
  r = cli(SHA, JSON.stringify([bot(summary(OLD, "✅ **No open security findings.**"))]));
  ok(r.code === 3 && r.out.trim() === `stale (it names ${OLD.slice(0, 7)})`, "cli: stale exits 3 with the fragment the shell quotes");
  r = cli(SHA, JSON.stringify([]));
  ok(r.code === 3 && r.out.trim() === "missing", "cli: missing exits 3");
  r = cli(SHA, "not json");
  ok(r.code === 2, "cli: unparsable input exits 2");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
