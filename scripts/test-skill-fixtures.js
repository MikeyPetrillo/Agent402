#!/usr/bin/env node
// A skill pack's fixture (/skills/<pack>/fixture and
// /api/skill-packs/<pack>/fixture, src/skills.js skillPackFixture) is built
// from the catalog, never typed:
//   1. for every pack, the fixture's example input IS the pack route's
//      published input, and its steps are the pack's tools in order;
//   2. each step's result is that tool's own published example result from
//      the catalog handed in (a changed example changes the fixture), and a
//      tool with none reads null, never an invented value;
//   3. the fixture says it is not a live run, and the page carries no price
//      (prices are quoted only where they are derived);
//   4. the pack page links its fixture; an unknown pack has none.
//
//   node scripts/test-skill-fixtures.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { SKILL_PACKS, skillPackFixture, skillPackFixturePage, skillPackPage } from "../src/skills.js";
import { buildSkillTools } from "../src/tools/skill-runner.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const packDefs = buildSkillTools({ getCatalog: () => ({}) });
const catalog = Object.fromEntries(packDefs.map((d) => [d.route, d]));
// Member tools: a published example result per slug, except one left without.
const members = [...new Set(SKILL_PACKS.flatMap((p) => p.toolSlugs))];
const withoutExample = members[0];
for (const s of members) {
  catalog[`GET /api/${s}`] = { route: `GET /api/${s}`, slug: s, price: "$0.001", discovery: s === withoutExample ? {} : { output: { example: { marker: `example-of-${s}` } } } };
}

let checked = 0;
for (const pack of SKILL_PACKS) {
  const def = packDefs.find((d) => d.slug === `skill-${pack.slug}`);
  if (!def) continue;
  const f = skillPackFixture("https://example.test", pack.slug, catalog);
  if (!f) { ok(false, `${pack.slug}: fixture builds`); continue; }
  checked++;
  const good = JSON.stringify(f.exampleInput) === JSON.stringify(def.discovery.input)
    && JSON.stringify(f.steps.map((s) => s.slug)) === JSON.stringify([...new Set(pack.toolSlugs)])
    && f.steps.every((s) => (s.slug === withoutExample ? s.exampleResult === null : s.exampleResult?.marker === `example-of-${s.slug}`))
    && f.exampleAnswer.steps.every((s) => (s.slug === withoutExample ? s.result === null || JSON.stringify(s.result) === "{}" : s.result?.marker === `example-of-${s.slug}`))
    && f.live === false;
  if (!good) ok(false, `${pack.slug}: input, steps and step results come from the catalog`);
}
ok(checked >= SKILL_PACKS.length - 1, `every pack's fixture input, steps and step results come from the catalog (${checked} packs)`);

const one = SKILL_PACKS.find((p) => packDefs.some((d) => d.slug === `skill-${p.slug}`));
const page = skillPackFixturePage("https://example.test", one.slug, catalog);
ok(typeof page === "string" && page.includes("It is not a live run"), "the fixture page says it is not a live run");
ok(!page.includes("$0.001") && !/\$\d/.test(page.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "")), "the fixture page quotes no price");
ok(page.includes(`/api/skill-packs/${one.slug}/fixture`), "the fixture page links its JSON");
ok(skillPackPage("https://example.test", one.slug, catalog).includes(`/skills/${one.slug}/fixture`), "the pack page links its fixture");
ok(skillPackFixture("https://example.test", "no-such-pack", catalog) === null && skillPackFixturePage("https://example.test", "no-such-pack", catalog) === null, "an unknown pack has no fixture");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
