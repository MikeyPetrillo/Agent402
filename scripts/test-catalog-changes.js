#!/usr/bin/env node
// GET /api/catalog-changes (src/catalog-changes.js) answers from the records
// the repo keeps, and its addition dates match git history:
//   1. src/generated/catalog-added.json matches the history of
//      scripts/published-slugs.json (scripts/gen-catalog-added.js --check;
//      needs the full-depth checkout, so a shallow clone fails here);
//   2. an added row's day is the table's day for its route segment or pack; a
//      route in the first commit gets no row and is counted on-or-before; a
//      route outside /api/<segment> is counted undated, never given a day;
//   3. every retired tool and pack is a row with its registry day and its
//      replacement only when that replacement is live;
//   4. a repriced row comes only from a "Pricing:" item: a one-word slug in
//      prose ("402 answer and") or a capitalized word ("DNS") is not one;
//   5. the query is read strictly (a bad date, kind, slug or limit is a 400
//      reason, never a silent clamp) and a capped answer says so in fields.
//
//   node scripts/test-catalog-changes.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { buildTable, readTable, diffTables, isShallow } from "./gen-catalog-added.js";
import { buildCatalogChanges, catalogChangesAnswer, parseCatalogChangesQuery, CATALOG_CHANGES_MAX_LIMIT } from "../src/catalog-changes.js";
import { RETIRED_TOOLS, RETIRED_PACKS } from "../src/retired-tools.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. the committed table against history
ok(!isShallow(), "the clone carries full history");
const stored = readTable();
ok(stored && stored.baseline && stored.tools && stored.packs, "src/generated/catalog-added.json exists");
if (!isShallow() && stored) {
  const drift = diffTables(stored, buildTable());
  ok(drift.length === 0, drift.length ? `table is stale, run: node scripts/gen-catalog-added.js --write\n  ${drift.slice(0, 12).join("\n  ")}` : "committed table matches history");
}

// 2-4. rows from a stub catalog and fixed records
const def = (route, slug) => [route, { route, slug, price: "$0.01" }];
const catalog = Object.fromEntries([
  def("GET /api/new-tool", "new-tool"),
  def("GET /api/old-tool", "old-tool"),
  def("POST /api/skill/new-pack", "skill-new-pack"),
  def("POST /v1/chat/completions", "v1-chat"),
  def("GET /api/answer", "answer"),
  def("GET /api/dns", "dns"),
  def("GET /api/meta", "meta"),
  def("GET /api/extract", "extract"),
  def("GET /api/tx-simulate", "tx-simulate"),
]);
const added = { baseline: "2026-09-24", tools: { "new-tool": "2026-12-01" }, packs: { "new-pack": "2026-11-30" } };
const entries = [
  { date: "2026-12-02", title: "t", items: ["Pricing: extract, tx-simulate and meta take a lower list price; each listing, 402 answer and the OpenAPI document quote it.", "Tools: `new-tool` is faster."] },
  { date: "2026-11-19", title: "t", items: ["Pricing: Lower prices on DNS lookup and FX rates."] },
];
const b = buildCatalogChanges(catalog, { added, entries });
const of = (kind) => b.rows.filter((r) => r.kind === kind);
ok(JSON.stringify(of("added").map((r) => [r.slug, r.date])) === JSON.stringify([["new-tool", "2026-12-01"], ["skill-new-pack", "2026-11-30"]]), "added rows carry the table's day for a route segment and a pack");
ok(b.onOrBefore === 6 && b.undated === 1, `first-commit routes counted on-or-before (${b.onOrBefore}) and the /v1 route undated (${b.undated})`);
const rep = of("repriced").map((r) => r.slug).sort();
ok(JSON.stringify(rep) === JSON.stringify(["extract", "meta", "tx-simulate"]), `repriced reads the Pricing list only (${rep.join(", ")}): not "402 answer", not "DNS", not a Tools item`);
ok(of("repriced").every((r) => r.price === "$0.01"), "a repriced row quotes the catalog's price");
const retired = of("retired");
ok(retired.length === Object.keys(RETIRED_TOOLS).length + Object.keys(RETIRED_PACKS).length, `every retired tool and pack is a row (${retired.length})`);
ok(retired.every((r) => r.replacement === null || catalog[r.replacement.route]), "a replacement is named only when it is live");
const firstTool = Object.entries(RETIRED_TOOLS)[0];
ok(retired.some((r) => r.slug === firstTool[0] && r.date === firstTool[1].retiredAt), "a retired row keeps the registry's day");
ok(b.rows.every((r, i) => i === 0 || b.rows[i - 1].date >= r.date), "rows are newest first");

// 5. the query
for (const [q, bad] of [[{ since: "2026-13" }, true], [{ kind: "moved" }, true], [{ slug: "A B" }, true], [{ limit: "0" }, true], [{ limit: String(CATALOG_CHANGES_MAX_LIMIT + 1) }, true], [{ limit: "5", kind: "added", since: "2026-01-01" }, false], [{}, false]]) {
  ok(Boolean(parseCatalogChangesQuery(q).error) === bad, `query ${JSON.stringify(q)} ${bad ? "refused" : "read"}`);
}
const a = catalogChangesAnswer(b, parseCatalogChangesQuery({ limit: "1" }));
ok(a.returned === 1 && a.matched === b.rows.length && a.truncated === true && a.complete === false, "a capped answer says so in fields");
const s = catalogChangesAnswer(b, parseCatalogChangesQuery({ since: "2026-12-01", kind: "added" }));
ok(s.changes.length === 1 && s.changes[0].slug === "new-tool" && s.complete, "since and kind filter the rows");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
