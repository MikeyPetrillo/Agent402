// scripts/test-steady-routes-to-repeat-use.js
// scripts/steady-routes-to-repeat-use.js reads the operator's steady-buyers
// answer (its byRoute list) and puts the routes steady wallets pay on the
// repeat-use list. Offline. Pins:
//   - the verdicts: a listed route is left alone; a route with no single
//     definition, no JSON object example, no fixed price, past the daily
//     check's run cap, or the suites' control route is skipped with why;
//   - the edits: slugs appended to REPEAT_USE_SLUGS under one comment, pins
//     added sorted, an existing pin never rewritten;
//   - the caller path, in a copy of the tree: a dry run writes nothing, and
//     --write lists a route from a kit the loaders did not import before,
//     after which the shape pins and the daily check's plan pass in that copy.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { routesOf, planAdditions, withSlugsAdded, withPinsAdded, ADDED_COMMENT, CONTROL_SLUGS } from "./steady-routes-to-repeat-use.js";
import { findToolDefs, repeatUseDefs, repeatUseKitDefs } from "./lib/repeat-use-defs.js";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";
import { copyModuleTree } from "./lib/tree-copy.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---------------------------------------------------------------- reading the answer
ok(routesOf({ steadyPayers: 1 }) === null && routesOf(null) === null, "an answer without byRoute is refused (a server before the field)");
const r = routesOf({ byRoute: [{ slug: "a-b", steadyPayers: 2, calls: 5 }, { slug: "c", steadyPayers: 1, calls: 1 }, { slug: "../x", steadyPayers: 9 }, { slug: 7, steadyPayers: 9 }] });
ok(r.length === 2 && r[0].slug === "a-b", "only slug-shaped routes are read");
ok(routesOf({ byRoute: [{ slug: "a", steadyPayers: 1 }, { slug: "b", steadyPayers: 3 }] }, { minPayers: 2 }).map((x) => x.slug).join() === "b", "--min-payers keeps routes at least that many wallets paid");

// ---------------------------------------------------------------- verdicts
const def = (slug, over = {}) => ({ slug, route: `GET /api/${slug}`, price: "$0.002", handler() {}, discovery: { output: { example: { price: 1, rows: [{ a: "x" }] } } }, ...over });
const fake = {
  good: [def("good")], cheap: [def("cheap", { price: "$0.001" })],
  binary: [def("binary", { discovery: { output: { example: "(raw image/png bytes, not JSON)" } } })],
  listy: [def("listy", { discovery: { output: { example: [{ a: 1 }] } } })],
  metered: [def("metered", { price: "metered" })],
  dear: [def("dear", { price: "$0.50" })],
  twice: [def("twice"), def("twice")],
  hash: [def("hash")],
};
const defsOf = async (slug) => fake[slug] || [];
const routes = ["perp-funding", "good", "binary", "listy", "metered", "dear", "twice", "gone", "hash", "cheap"].map((slug, i) => ({ slug, steadyPayers: 10 - i, calls: 20 }));
const plan = await planAdditions(routes, { defsOf, planUsd: 0.1, runMaxUsd: 0.25 });
const why = (slug) => plan.skipped.find((s) => s.slug === slug)?.why || "";
ok(plan.listed.join() === "perp-funding", "a route already listed is left alone");
ok(plan.adds.map((a) => a.slug).join() === "good,cheap", `routes that can join, in the answer's order (${plan.adds.map((a) => a.slug)})`);
ok(JSON.stringify(plan.adds[0].pin) === JSON.stringify({ route: "GET /api/good", fields: { price: "number", rows: "array", "rows[]": "object", "rows[].a": "string" } }), "the pin is the route and the example's sorted shape");
ok(/not a JSON object/.test(why("binary")) && /not a JSON object/.test(why("listy")), "a binary or array example has no shape to pin: skipped");
ok(/fixed list price/.test(why("metered")), "a route with no fixed price: skipped");
ok(/run cap/.test(why("dear")), "a route that takes the daily check past its run cap: skipped");
ok(/2 catalog definitions/.test(why("twice")) && /no catalog definition/.test(why("gone")), "no single definition: skipped");
ok(CONTROL_SLUGS.includes("hash") && /control/.test(why("hash")), "the suites' control route: skipped");
ok(Math.abs(plan.planUsdAfter - 0.103) < 1e-9, "the plan total counts each addition");
const tight = await planAdditions([{ slug: "good", steadyPayers: 1 }, { slug: "cheap", steadyPayers: 1 }], { defsOf, planUsd: 0.248, runMaxUsd: 0.25 });
ok(tight.adds.map((a) => a.slug).join() === "good" && /run cap/.test(tight.skipped[0]?.why), "the cap is counted across additions, not per route");
const control = await planAdditions(REPEAT_USE_SLUGS.map((slug) => ({ slug, steadyPayers: 1 })), { defsOf: async () => { throw new Error("read"); }, planUsd: 0 });
ok(control.adds.length === 0 && control.skipped.length === 0 && control.listed.length === REPEAT_USE_SLUGS.length, "control: every listed route reads nothing and adds nothing");

// ---------------------------------------------------------------- edits
const src = readFileSync(new URL("../src/repeat-use-tools.js", import.meta.url), "utf8");
const once = withSlugsAdded(src, ["good", "cheap"]);
const twice = withSlugsAdded(once, ["more"]);
ok(once.includes(`${ADDED_COMMENT}\n  "good", "cheap",\n]);`), "slugs go at the end of the list under the comment");
ok(twice.split(ADDED_COMMENT).length === 2 && twice.includes(`  "good", "cheap",\n  "more",\n]);`), "a second run adds a line under the same comment");
ok(withSlugsAdded(src, []) === src, "nothing to add leaves the file as it is");
ok(once.replace(`\n${ADDED_COMMENT}\n  "good", "cheap",`, "") === src, "nothing else in the file changes");
let threw = false; try { withSlugsAdded("export const X = 1;", ["a"]); } catch { threw = true; }
ok(threw, "a file without the list is refused, not guessed at");
const pins = JSON.stringify({ note: "n", tools: { zeta: { route: "GET /z", fields: { a: "string" } }, good: { route: "GET /old", fields: { kept: "string" } } } });
const pinned = JSON.parse(withPinsAdded(pins, plan.adds));
ok(pinned.note === "n" && Object.keys(pinned.tools).join() === "cheap,good,zeta", "pins added and sorted, the note kept");
ok(pinned.tools.good.route === "GET /old", "an existing pin is never rewritten");

// ---------------------------------------------------------------- definitions outside the kits
const kit = await repeatUseKitDefs();
ok(REPEAT_USE_SLUGS.every((s) => kit.filter((t) => t.slug === s).length === 1), "control: the kits hold one definition of every listed slug, as before");
const weather = await findToolDefs("weather-current");
ok(weather.length === 1 && weather[0].route === "GET /api/weather-current" && !kit.some((t) => t.slug === "weather-current"), "a slug outside the kits is found by its definition in src/tools/ (weather-current)");
ok((await findToolDefs("no-such-tool")).length === 0 && (await findToolDefs("../../x")).length === 0, "an unknown or path-like slug finds nothing");
const withWeather = await repeatUseDefs([...REPEAT_USE_SLUGS, "weather-current"]);
ok(withWeather.filter((t) => t.slug === "weather-current").length === 1 && withWeather.length === kit.length + 1, "the loaders add exactly the missing slug's definition");

// ---------------------------------------------------------------- the caller path, in a copy of the tree
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "steady-routes-"));
try {
  const copy = copyModuleTree(ROOT, join(tmp, "tree"));
  // The daily check's script reads the buyer guard, which imports the client package's asset list.
  cpSync(join(ROOT, "client"), join(copy, "client"), { recursive: true, filter: (p) => !p.includes("node_modules") });
  // Its offline suite reads the workflow it runs in.
  cpSync(join(ROOT, ".github/workflows/repeat-use-check.yml"), join(copy, ".github/workflows/repeat-use-check.yml"));
  const run = (args, input) => spawnSync(process.execPath, args, { cwd: copy, input, encoding: "utf8", env: { ...process.env, CI: "" }, timeout: 240_000 });
  const answer = JSON.stringify({ steadyPayers: 3, byRoute: [{ slug: "perp-funding", steadyPayers: 3, calls: 30 }, { slug: "weather-current", steadyPayers: 2, calls: 9 }, { slug: "qr", steadyPayers: 1, calls: 2 }] });
  const toolsFile = join(copy, "src/repeat-use-tools.js"), shapesFile = join(copy, "scripts/repeat-use-shapes.json");
  const before = [readFileSync(toolsFile, "utf8"), readFileSync(shapesFile, "utf8")];
  const dry = run(["scripts/steady-routes-to-repeat-use.js"], answer);
  ok(dry.status === 0 && /ADD weather-current/.test(dry.stdout) && /SKIP qr/.test(dry.stdout) && /dry run: nothing written/.test(dry.stdout), `a dry run prints the addition and the skip (${dry.status} ${dry.stderr.slice(0, 200)})`);
  ok(readFileSync(toolsFile, "utf8") === before[0] && readFileSync(shapesFile, "utf8") === before[1], "a dry run writes nothing");
  const bad = run(["scripts/steady-routes-to-repeat-use.js"], "{}");
  ok(bad.status === 2, "an answer without byRoute exits 2");
  const wrote = run(["scripts/steady-routes-to-repeat-use.js", "--write"], answer);
  ok(wrote.status === 0 && /wrote 1 route/.test(wrote.stdout), `--write lists one route (${wrote.status} ${wrote.stderr.slice(0, 200)})`);
  const after = readFileSync(toolsFile, "utf8");
  ok(after.includes(`${ADDED_COMMENT}\n  "weather-current",\n]);`), "weather-current is on the copy's list");
  ok(JSON.parse(readFileSync(shapesFile, "utf8")).tools["weather-current"]?.route === "GET /api/weather-current", "its pin is in the copy's pins file");
  const shapes = run(["scripts/test-repeat-use-shapes.js"]);
  ok(shapes.status === 0 && /ok - weather-current: answer shape unchanged/.test(shapes.stdout), `the copy's shape pins pass with the new route (${shapes.status} ${(shapes.stderr || "").slice(0, 300)})`);
  const check = run(["scripts/test-repeat-use-check.js"]);
  ok(check.status === 0 && /ok - weather-current: signed under its list price/.test(check.stdout), `the copy's daily check plans a buy of it under the run cap (${check.status} ${(check.stderr || "").slice(0, 300)})`);
  const again = run(["scripts/steady-routes-to-repeat-use.js", "--write"], answer);
  ok(again.status === 0 && /nothing to add/.test(again.stdout) && readFileSync(toolsFile, "utf8") === after, "a second run finds it listed and writes nothing");
} finally { rmSync(tmp, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
