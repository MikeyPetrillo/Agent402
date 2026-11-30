// The personal-data classifier (src/route-category.js) and the hand-off
// families (handOffFamilyOf, src/capability-gaps.js) against real listing
// texts: outside sellers' names, slugs, paths, tags and description leads as
// the public seller index served them, scrubbed of every origin, host, seller
// name and address (scripts/fixtures/route-category-listing-corpus.json).
// test-route-category-differential.js reads phrases built for it; this reads
// what sellers actually write.
//
// Each row carries three frozen verdicts: `main` (the classifier frozen at
// scripts/fixtures/route-category-main-981600ca6.js), `current` and `handOff`.
// A change to either rule that flips a row fails here, naming the row: if the
// flip is intended, record the new verdict in the fixture and, for a row with
// a hand `review`, its new class in the same change. A row that main refused
// and the current rule passes is the segment reading's one relaxation (a list
// separator outside brackets) and carries the review class saying so.
// Deterministic; offline.
//
//   node scripts/test-route-category-corpus.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { routeExcludedCategory } from "../src/route-category.js";
import { handOffFamilyOf } from "../src/capability-gaps.js";
import * as frozen from "./fixtures/route-category-main-981600ca6.js";

let pass = 0;
let fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log(`FAIL - ${m}`); } };

const { rows } = JSON.parse(readFileSync(new URL("./fixtures/route-category-listing-corpus.json", import.meta.url), "utf8"));
const label = (r) => JSON.stringify(r.name.slice(0, 80));
const FIELDS = ["route", "slug", "name", "tags", "description"];

// Controls: the corpus is real-sized and holds both verdicts.
ok(Array.isArray(rows) && rows.length >= 300, `control: the corpus holds ${rows?.length} listings`);
const refused = rows.filter((r) => r.current);
ok(refused.length >= 40 && rows.length - refused.length >= 200, `control: ${refused.length} refused and ${rows.length - refused.length} passed listings`);
ok(rows.some((r) => r.handOff), "control: some listings are named for a hand-off family");
ok(rows.some((r) => r.main && !r.current), "control: at least one listing main refused and the current rule passes");

// The fixture holds only the fields the classifiers read, with no origin, host or address.
{
  const extra = rows.filter((r) => Object.keys(r).some((k) => ![...FIELDS, "main", "current", "handOff", "review", "reviewHandOff"].includes(k)));
  ok(extra.length === 0, `every row holds only the read fields and its verdicts (${extra.length} with more)`);
  const HOSTLIKE = /https?:|\b0x[0-9a-f]{6,}|\b[a-z0-9-]+\.(?:com|net|org|io|ai|dev|app|xyz|co|sh)\b/i;
  const leaks = rows.filter((r) => FIELDS.some((f) => HOSTLIKE.test([].concat(r[f]).join(" "))));
  ok(leaks.length === 0, `no row carries a URL, host or address (${leaks.length}${leaks.length ? `: ${leaks.slice(0, 3).map(label).join(" ; ")}` : ""})`);
  const keys = new Set(rows.map((r) => JSON.stringify(FIELDS.map((f) => r[f])).toLowerCase()));
  ok(keys.size === rows.length, `rows are distinct (${rows.length - keys.size} duplicates)`);
}

// Frozen verdicts.
const changed = { main: [], current: [], handOff: [] };
for (const r of rows) {
  const row = Object.fromEntries(FIELDS.map((f) => [f, r[f]]));
  const m = frozen.routeExcludedCategory(row);
  const c = routeExcludedCategory(row);
  const h = handOffFamilyOf(row)?.id ?? null;
  if (m !== r.main) changed.main.push(`${label(r)} ${r.main} -> ${m}`);
  if (c !== r.current) changed.current.push(`${label(r)} ${r.current} -> ${c}`);
  if (h !== r.handOff) changed.handOff.push(`${label(r)} ${r.handOff} -> ${h}`);
}
ok(changed.main.length === 0, `the frozen main classifier reads every row as recorded (${changed.main.length} changed${changed.main.length ? `: ${changed.main.slice(0, 8).join(" ; ")}` : ""})`);
ok(changed.current.length === 0, `the personal-data rule reads every row as recorded (${changed.current.length} changed${changed.current.length ? `: ${changed.current.slice(0, 12).join(" ; ")}` : ""})`);
ok(changed.handOff.length === 0, `the hand-off families read every row as recorded (${changed.handOff.length} changed${changed.handOff.length ? `: ${changed.handOff.slice(0, 12).join(" ; ")}` : ""})`);

// Every difference from main is the reviewed relaxation, and main's
// refusals are otherwise kept.
{
  const relaxed = rows.filter((r) => r.main && !r.current);
  const unreviewed = relaxed.filter((r) => r.review?.class !== "list-separator-fix");
  ok(unreviewed.length === 0, `every listing main refused and the rule now passes is a reviewed list-separator case (${unreviewed.length} not${unreviewed.length ? `: ${unreviewed.map(label).join(" ; ")}` : ""})`);
  const added = rows.filter((r) => !r.main && r.current);
  ok(added.length === 0, `the rule refuses nothing main passed (${added.length}${added.length ? `: ${added.map(label).join(" ; ")}` : ""})`);
}

// The hand reviews agree with the verdicts they describe, so fixing a known
// wrong row means updating its review in the same change.
{
  const REFUSED_CLASSES = new Set(["false-refusal", "company-contacts"]);
  const PASSED_CLASSES = new Set(["miss", "list-separator-fix"]);
  const bad = rows.filter((r) => r.review && !(REFUSED_CLASSES.has(r.review.class) ? r.current : PASSED_CLASSES.has(r.review.class) ? !r.current : false));
  ok(bad.length === 0, `every review class matches its row's verdict (${bad.length}${bad.length ? `: ${bad.map((r) => `${label(r)} ${r.review.class}`).join(" ; ")}` : ""})`);
  const badHand = rows.filter((r) => r.reviewHandOff && !(r.reviewHandOff.class === "handoff-wrong" && r.handOff));
  ok(badHand.length === 0, `every hand-off review names a row that is named for a family (${badHand.length})`);
  for (const cls of ["false-refusal", "company-contacts", "miss"]) ok(rows.some((r) => r.review?.class === cls), `control: the corpus holds reviewed ${cls} rows`);
}

const pct = (n) => `${((100 * n) / rows.length).toFixed(1)}%`;
console.log(`corpus: ${rows.length} listings, ${refused.length} refused as personal data (${pct(refused.length)}), ${rows.filter((r) => r.handOff).length} named for a hand-off family`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
