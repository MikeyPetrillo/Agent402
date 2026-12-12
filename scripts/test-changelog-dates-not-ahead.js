// No changelog entry is dated after today.
//
// Why: a changelog group was dated the day after the merge that shipped it,
// more than once: written ahead for a merge planned for the next day, or from
// a clock in another zone. A public record that says a change shipped on a
// day that has not come is false the moment it is served. The merge day is
// read in US Eastern time (the operator's day): a date later than today there
// fails, in src/changelog.js (the served page and feed) and in the markdown
// changelog (CHANGELOG.md and its archive). The legal pages' printed dates are
// held by scripts/test-legal-dates.js.
//
//   node scripts/test-changelog-dates-not-ahead.js
//   CHANGELOG_TODAY=2026-12-09 node scripts/test-changelog-dates-not-ahead.js
// The second form grades the files as of that day.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readChangelogMd } from "./lib/changelog-md.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

/** Today's date in US Eastern time, as YYYY-MM-DD. */
export function easternToday(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Every date a changelog source gives an entry, with where it was read. */
export function jsDates(src) {
  return [...src.matchAll(/^\s*date:\s*"(\d{4}-\d{2}-\d{2})"/gm)].map((m) => ({ date: m[1], at: `src/changelog.js:${src.slice(0, m.index).split("\n").length}` }));
}
export function mdDates(text) {
  return [...text.matchAll(/^#{2,3} [^\n]*?(\d{4}-\d{2}-\d{2})/gm)].map((m) => ({ date: m[1], at: `markdown changelog: ${m[0].slice(0, 60)}` }));
}
export const ahead = (rows, today) => rows.filter((r) => r.date > today);

// ---- controls ------------------------------------------------------------------
{
  ok(easternToday(new Date("2026-12-10T03:30:00Z")) === "2026-12-09", "control: 22:30 Eastern on Dec 9 (03:30 UTC on Dec 10) is still Dec 9");
  ok(easternToday(new Date("2026-12-10T05:30:00Z")) === "2026-12-10", "control: 00:30 Eastern on Dec 10 is Dec 10");
  const plantedJs = 'const ENTRIES = [\n  {\n    date: "2026-12-10",\n    items: [],\n  },\n  {\n    date: "2026-12-09",\n  },\n];';
  ok(ahead(jsDates(plantedJs), "2026-12-09").length === 1 && ahead(jsDates(plantedJs), "2026-12-10").length === 0, "control: a src/changelog.js group dated a day ahead is caught, and passes on that day");
  const plantedMd = "## v9.9.9 - 2026-12-10\n\n### 2026-12-10\n\n- x\n\n## v9.9.8 - 2026-12-09\n";
  ok(ahead(mdDates(plantedMd), "2026-12-09").length === 2, "control: a markdown release heading and group heading dated ahead are both caught");
}

// ---- the files ------------------------------------------------------------------
const today = /^\d{4}-\d{2}-\d{2}$/.test(process.env.CHANGELOG_TODAY || "") ? process.env.CHANGELOG_TODAY : easternToday();
const js = jsDates(readFileSync(join(ROOT, "src", "changelog.js"), "utf8"));
const md = mdDates(readChangelogMd(ROOT));
ok(js.length > 50 && md.length > 50, `read ${js.length} dated groups in src/changelog.js and ${md.length} dated headings in the markdown changelog`);
for (const r of [...ahead(js, today), ...ahead(md, today)]) ok(false, `${r.at} is dated ${r.date}, after today (${today}, US Eastern)`);
ok(ahead(js, today).length === 0 && ahead(md, today).length === 0, `no changelog entry is dated after ${today}`);

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (changelog dates)`);
process.exit(fail ? 1 : 0);
