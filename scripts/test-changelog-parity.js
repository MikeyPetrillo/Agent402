// CHANGELOG.md and the /changelog page (src/changelog.js) tell one story:
//   - no item appears twice in src/changelog.js (anywhere in the file);
//   - from PARITY_FROM on, every dated group is in both files: the same dates,
//     the same number of groups per date, and each group (in file order within
//     its date) carries the same number of items. Before TEXT_PARITY_FROM the
//     wording may differ; an item in one file and not the other changes a
//     count;
//   - from TEXT_PARITY_FROM on, each item says the same thing in both files:
//     the markdown item under its "Category:" line, read as "Category: item",
//     equals the page's item once wrapping, backquotes and the case of the
//     item's first letter are set aside;
//   - from 2026-11-09 to 2026-11-30 an item is one sentence, but for a counted
//     few (pinned records, retirements, legal items), under a word ceiling;
//   - the markdown history is CHANGELOG.md (recent releases) and
//     CHANGELOG-archive.md (older ones, read after it): each release is in one
//     file only, whole, every archived release is older than every release
//     CHANGELOG.md keeps, and each file links the other.
// Groups dated before PARITY_FROM predate this check and are not compared.
//
//   node scripts/test-changelog-parity.js [CHANGELOG.md] [src/changelog.js]
// (a path given reads that one file; by default both markdown files are read)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { CHANGELOG_MD_FILES, readChangelogMd } from "./lib/changelog-md.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PARITY_FROM = "2026-11-05";
const TEXT_PARITY_FROM = "2026-11-09";
const mdText = process.argv[2] ? readFileSync(resolve(process.argv[2]), "utf8") : readChangelogMd(ROOT);
const jsPath = resolve(process.argv[3] || `${ROOT}/src/changelog.js`);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// CHANGELOG.md: a group is a "### YYYY-MM-DD ..." heading; its items are the
// lines that start with "- " until the next heading, each under the last
// "Category:" line above it.
function mdGroups(text) {
  const out = [];
  let cur = null, cat = "";
  for (const line of text.split("\n")) {
    const h = /^### (\d{4}-\d{2}-\d{2})\b/.exec(line);
    if (h) { cur = { date: h[1], items: [], cats: [], head: line.slice(4) }; out.push(cur); cat = ""; continue; }
    if (/^#{1,3} /.test(line)) { cur = null; continue; }
    const c = cur && /^([A-Z][A-Za-z ]{0,40}):$/.exec(line);
    if (c) { cat = c[1]; continue; }
    if (cur && /^- /.test(line)) { cur.items.push(line.slice(2)); cur.cats.push(cat); }
    else if (cur && /^\s+\S/.test(line) && cur.items.length) cur.items[cur.items.length - 1] += ` ${line.trim()}`;
  }
  return out;
}

const md = mdGroups(mdText);
const { CHANGELOG_ENTRIES: js } = await import(pathToFileURL(jsPath).href);
ok(Array.isArray(js) && js.length > 0 && md.length > 0, `both files parse (${md.length} markdown groups, ${js?.length} page entries)`);

// 1. No duplicated item on the page.
const seen = new Map();
const dups = [];
for (const e of js) for (const item of e.items || []) {
  const k = String(item).trim();
  if (seen.has(k)) dups.push(`${e.date}: "${k.slice(0, 80)}" (also ${seen.get(k)})`);
  else seen.set(k, e.date);
}
ok(dups.length === 0, `no item appears twice in src/changelog.js${dups.length ? `: ${dups.join("; ")}` : ""}`);
const mdDups = [];
for (const g of md) {
  const s = new Set();
  for (const i of g.items) { if (s.has(i)) mdDups.push(`${g.date}: "${i.slice(0, 80)}"`); s.add(i); }
}
ok(mdDups.length === 0, `no item appears twice in one CHANGELOG.md group${mdDups.length ? `: ${mdDups.join("; ")}` : ""}`);

// 2. Dated groups from PARITY_FROM on pair up, with equal item counts.
const byDate = (groups, itemsOf) => {
  const m = new Map();
  for (const g of groups) {
    if (!(g.date >= PARITY_FROM)) continue;
    if (!m.has(g.date)) m.set(g.date, []);
    m.get(g.date).push(itemsOf(g).length);
  }
  return m;
};
const mdBy = byDate(md, (g) => g.items);
const jsBy = byDate(js, (e) => e.items || []);
ok(mdBy.size > 0 && jsBy.size > 0, `groups dated ${PARITY_FROM} or later exist in both files (${mdBy.size} and ${jsBy.size} dates)`);
for (const date of [...new Set([...mdBy.keys(), ...jsBy.keys()])].sort().reverse()) {
  const a = mdBy.get(date), b = jsBy.get(date);
  if (!a || !b) { ok(false, `${date}: a dated group is in ${a ? "CHANGELOG.md" : "src/changelog.js"} only`); continue; }
  ok(a.length === b.length, `${date}: ${a.length} group(s) in CHANGELOG.md, ${b.length} in src/changelog.js`);
  ok(JSON.stringify(a) === JSON.stringify(b), `${date}: item counts per group match (CHANGELOG.md ${a.join(",")}; src/changelog.js ${b.join(",")})`);
}

// 3. From TEXT_PARITY_FROM on, the items say the same thing in both files.
{
  const norm = (s) => String(s).replace(/`/g, "").replace(/\s+/g, " ").trim().replace(/^([A-Za-z ]{1,40}: )(.)/, (m, p, f) => p + f.toLowerCase());
  const seenAt = new Map();
  let compared = 0;
  const diffs = [];
  for (const g of md) {
    if (!(g.date >= TEXT_PARITY_FROM)) continue;
    const k = seenAt.get(g.date) ?? 0;
    seenAt.set(g.date, k + 1);
    const page = js.filter((e) => e.date === g.date)[k];
    g.items.forEach((item, i) => {
      compared++;
      const a = norm(g.cats[i] ? `${g.cats[i]}: ${item}` : item), b = norm(page?.items?.[i] ?? "");
      if (a !== b) {
        let at = 0;
        while (at < a.length && a[at] === b[at]) at++;
        diffs.push(`${g.date} item ${i + 1}: CHANGELOG.md "...${a.slice(Math.max(0, at - 30), at + 50)}" vs src/changelog.js "...${b.slice(Math.max(0, at - 30), at + 50)}"`);
      }
    });
  }
  ok(compared > 0 && diffs.length === 0, `items dated ${TEXT_PARITY_FROM} or later read the same in both files (${compared} compared)${diffs.length ? `:\n    ${diffs.join("\n    ")}` : ""}`);
}

// 4. One sentence an item. From ONE_SENTENCE_FROM to ONE_SENTENCE_TO the page's
// items were rewritten to one sentence each. The items left whole are the ones
// another suite pins or that are a record in their own right: a retirement or
// removed-field list, a dated legal item, a disclaimer sentence, the lead
// line, a sentence read from another module. Their count and the range's word
// count are held here: an item that grows a second sentence, or text added
// back, fails. A new exception lowers nothing; it replaces one on the list.
{
  const ONE_SENTENCE_FROM = "2026-11-09", ONE_SENTENCE_TO = "2026-11-30";
  const WHOLE_MAX = 41, WORDS_MAX = 28400; // 220 items and 30,358 words before the rewrite
  const sentences = (s) => String(s).split(/(?<=[a-z0-9`)"']\.|[?!])\s+(?=\S)/).length;
  ok(sentences("Tools: a.b reads v2.1 of the U.S. list; it answers 200.") === 1 && sentences("Tools: one ends `here`. Two starts.") === 2 && sentences("Site: /a moved. /b answers.") === 2, "control: a sentence ends at a period after a word or a code span, never inside a version, a path or an initialism");
  const inRange = js.filter((e) => e.date >= ONE_SENTENCE_FROM && e.date <= ONE_SENTENCE_TO).flatMap((e) => (e.items || []).map((i) => ({ date: e.date, text: String(i) })));
  const whole = inRange.filter((i) => sentences(i.text) > 1);
  const words = inRange.reduce((n, i) => n + i.text.trim().split(/\s+/).length, 0);
  ok(inRange.length > 500 && whole.length <= WHOLE_MAX, `items dated ${ONE_SENTENCE_FROM} to ${ONE_SENTENCE_TO} are one sentence each: ${whole.length} of ${inRange.length} hold more (at most ${WHOLE_MAX})${whole.length > WHOLE_MAX ? `:\n    ${whole.slice(0, 12).map((i) => `${i.date} "${i.text.slice(0, 70)}"`).join("\n    ")}` : ""}`);
  ok(words <= WORDS_MAX, `items dated ${ONE_SENTENCE_FROM} to ${ONE_SENTENCE_TO} hold ${words} words (at most ${WORDS_MAX})`);
}

// A release heading ("## vX.Y.Z - date") sits above the groups it shipped:
// no dated group under "## Unreleased" is dated on or before the newest
// release heading's date (the release would leave its own changes unlisted).
{
  const text = mdText;
  const lines = text.split("\n");
  const rel = lines.map((l) => /^## v(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})\b/.exec(l)).find(Boolean);
  const relAt = rel ? lines.findIndex((l) => l.startsWith(`## v${rel[1]} `)) : -1;
  const unrelAt = lines.findIndex((l) => /^## Unreleased\b/.test(l));
  const stranded = unrelAt >= 0 && relAt > unrelAt
    ? lines.slice(unrelAt, relAt).map((l) => /^### (\d{4}-\d{2}-\d{2})\b/.exec(l)?.[1]).filter((d) => d && d <= rel[2])
    : [];
  ok(!!rel && stranded.length === 0, `the newest release heading (v${rel?.[1]} - ${rel?.[2]}) sits above every group it shipped (${stranded.length} group(s) dated on or before it left under Unreleased)`);
}

// A dated group sits under the release that shipped it: no group under a
// "## vX.Y.Z - date" heading dated PARITY_FROM or later is dated later than
// that release (earlier releases predate this check and are not read).
{
  const later = (text) => {
    let rel = null;
    const out = [];
    for (const line of text.split("\n")) {
      const r = /^## v(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})\b/.exec(line);
      if (r) { rel = r[2] >= PARITY_FROM ? { v: r[1], date: r[2] } : null; continue; }
      if (/^## /.test(line)) { rel = null; continue; }
      const g = /^### (\d{4}-\d{2}-\d{2})\b(.*)/.exec(line);
      if (g && rel && g[1] > rel.date) out.push(`"${line.slice(4, 70)}" under v${rel.v} (${rel.date})`);
    }
    return out;
  };
  ok(later("## v9.1.0 - 2099-01-02\n### 2099-01-03 (a)\n## v9.0.0 - 2099-01-01\n### 2099-01-01 (b)\n").length === 1
     && later("## Unreleased\n### 2099-01-09 (a)\n## v9.0.0 - 2099-01-01\n### 2099-01-01 (b)\n").length === 0,
     "control: a group dated after its release is found, an unreleased one is not");
  const found = later(mdText);
  ok(found.length === 0, `no dated group is later than the release it sits under${found.length ? `: ${found.join("; ")}` : ""}`);
}

// The two markdown files split the history at a release boundary.
if (!process.argv[2]) {
  const [recentFile, archiveFile] = CHANGELOG_MD_FILES;
  const recentText = readFileSync(`${ROOT}/${recentFile}`, "utf8"), archiveText = readFileSync(`${ROOT}/${archiveFile}`, "utf8");
  const releases = (text) => [...text.matchAll(/^## v(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})\b/gm)].map((m) => ({ v: m[1], date: m[2] }));
  const recent = releases(recentText), archived = releases(archiveText);
  ok(recent.length > 0 && archived.length > 0, `${recentFile} keeps ${recent.length} releases and ${archiveFile} holds ${archived.length}`);
  const both = recent.filter((r) => archived.some((a) => a.v === r.v));
  ok(both.length === 0, `no release is in both files${both.length ? `: ${both.map((r) => r.v).join(", ")}` : ""}`);
  const oldestKept = recent[recent.length - 1], newestArchived = archived[0];
  ok(!!oldestKept && !!newestArchived && newestArchived.date <= oldestKept.date, `every archived release (newest v${newestArchived?.v}, ${newestArchived?.date}) is no newer than the oldest one ${recentFile} keeps (v${oldestKept?.v}, ${oldestKept?.date})`);
  // Nothing sits in the archive outside a release: its text before the first
  // release heading is its own heading and lead only.
  const lead = archiveText.slice(0, archiveText.indexOf("\n## v"));
  ok(!/^(### |- )/m.test(lead), `${archiveFile} holds no dated group or item outside a release`);
  ok(recentText.includes(`](${archiveFile})`) && archiveText.includes(`](${recentFile})`), `${recentFile} links ${archiveFile} and the archive links back`);
  ok(recentText.includes(`v${newestArchived?.v} and earlier`) && archiveText.includes(`v${newestArchived?.v} and earlier`), `both leads name the newest archived release (v${newestArchived?.v})`);
}

// A dated entry keeps the words it was written with: no history item reads a
// live constant whose words can change (the onchain-sql walk sentences and the
// settle-first sentence family), so a later wording never rewrites history.
{
  const { readFileSync: rf } = await import("node:fs");
  const page = rf(new URL("../src/changelog.js", import.meta.url), "utf8");
  const live = ["SQL_WINDOW_MAX_QUERIES", "SQL_WALK_CHARGE", "SETTLE_FIRST_TEXT", "FAILED_CALL_TEXT", "SETTLE_FIRST_SENTENCE", "FAILED_CALL_SENTENCE"];
  const reads = live.filter((n) => new RegExp(`\\$\\{[^}]*\\b${n}\\b`).test(page));
  ok(reads.length === 0, `no dated changelog item interpolates a live sentence constant (${reads.join(", ") || "none"})`);
  const { SETTLE_FIRST_HISTORY_2026_11_22: frozen } = await import("../src/settle-first-copy.js");
  ok(typeof frozen === "string" && /^some calls are paid before they run/.test(frozen), "the frozen settle-first history words are a literal");
  // The words each dated item was first published with (2.26 and 2.27.0
  // renders), so a later release's wording is never written into history.
  const WRITTEN = {
    settleFirst2026_11_22: "some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review.",
    sqlWalk: "A walk that read at least one day is a served answer and is charged at this route's price, even when it is partial or holds no rows; a walk that read no day answers 422 and is not charged (a Tempo push payment is final before the call and is booked as owed). A caller who leaves mid-walk gets no further day sent.",
  };
  ok(frozen === WRITTEN.settleFirst2026_11_22, "the 2026-11-22 settle-first history words are the words that entry was published with");
  ok(page.includes(JSON.stringify(`Tools: ${WRITTEN.sqlWalk}`)), "the onchain-sql walk history item keeps the words it was published with");
  const md = rf(new URL("../CHANGELOG.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  ok(md.includes(`- ${WRITTEN.sqlWalk}`), "CHANGELOG.md's onchain-sql walk history item keeps its published words");
  ok(md.includes(`- On a server that does not set \`GATEWAY_SETTLE_FIRST=off\`, ${WRITTEN.settleFirst2026_11_22} This covers model calls`), "CHANGELOG.md's 2026-11-22 settle-first item keeps its published words");
}

// A route that can settle before it runs (src/settle-first-tools.js) may be
// charged for a failure, so the newest release never calls one of its failures
// uncharged unless the item carries the settle-first sentence.
{
  const { SETTLE_FIRST_BATCH_TOOLS, SETTLE_FIRST_CATALOG_TOOLS, SETTLE_FIRST_REPORT_TOOLS, SETTLE_FIRST_SHARED_TOOLS } = await import("../src/settle-first-tools.js");
  const { SETTLE_FIRST_MARK: mark } = await import("../src/settle-first-copy.js");
  const slugs = new Set([...SETTLE_FIRST_CATALOG_TOOLS, ...SETTLE_FIRST_REPORT_TOOLS, ...SETTLE_FIRST_SHARED_TOOLS, ...SETTLE_FIRST_BATCH_TOOLS].map((t) => t.slug));
  const { CHANGELOG_ENTRIES: entries } = await import("../src/changelog.js");
  const newest = entries.filter((e) => e.date === entries[0].date).flatMap((e) => e.items);
  const callsUncharged = (t) => /\buncharged\b|\bnot charged\b/.test(t) && !t.includes(mark) && [...t.matchAll(/`([a-z0-9-]+)`/g)].some((m) => slugs.has(m[1]));
  const bad = newest.filter(callsUncharged);
  ok(slugs.has("official-site") && bad.length === 0, `no item of the newest release calls a settle-first route's failure uncharged (${bad.map((t) => t.slice(0, 60)).join(" | ") || "none"})`);
  // Controls: the newest release's items are read, and the same rule flags an
  // item that calls a settle-first route's failure uncharged without the mark.
  ok(newest.length > 0 && newest.every((t) => typeof t === "string" && t.length > 0), `control: the newest release's items are read (${newest.length})`);
  ok(callsUncharged("Tools: `official-site` answers 502 and is not charged.") && !callsUncharged(`Tools: \`official-site\` answers 502 and is not charged. ${mark}`), "control: the rule flags a settle-first route's failure called uncharged, and passes one that carries the mark");
}

// No item carries a doubled mark where one sentence ends (",." or ".,").
{
  const { CHANGELOG_ENTRIES: all } = await import("../src/changelog.js");
  const stray = all.flatMap((e) => e.items).filter((t) => /[,;:][.]|[.][,;]/.test(t.replace(/`[^`]*`/g, "").replace(/\d[.,]\d/g, "")));
  ok(stray.length === 0, `no changelog item ends a clause with a doubled mark (${stray.map((t) => t.slice(0, 60)).join(" | ") || "none"})`);
}

console.log(`\ntest-changelog-parity: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
