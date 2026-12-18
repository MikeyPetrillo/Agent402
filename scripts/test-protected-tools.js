// scripts/test-protected-tools.js
// A protected tool is never changed in place (scripts/lib/protected-tools.js):
// against main, each tool of the private list keeps its route, its price (or a
// lower one), its sample output's fields and types, its inputs, and when it
// takes the money, unless an exception names that exact change.
//
// The list is PROTECTED_TOOLS_JSON or the file PROTECTED_TOOLS_FILE names; with
// neither the comparison is not made. CI logs are public, so there a failure is
// a count and never a name.
//
// Offline. The base is PROTECTED_TOOLS_BASE (any commit-ish), else the merge
// base with main (scripts/lib/base-tree.js); under CI one must be readable.
//
//   PROTECTED_TOOLS_FILE=<private path> node scripts/test-protected-tools.js
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brokenPromises, findings, listFaults, readList, reportLines } from "./lib/protected-tools.js";
import { baseRef, withBaseTree } from "./lib/base-tree.js";
import { mainRefusal } from "./ci/run-test-job.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const publicLog = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const finish = () => { console.log(`\ntest-protected-tools: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };

// ---- the rule, on made-up tools
{
  const t = { route: "GET /api/a", priceUsd: 0.002, output: { a: "number", "b.c": "string", d: "null" }, inputs: ["q", "n"], required: ["q"], settlesFirst: false };
  const kinds = (now) => brokenPromises(t, now === undefined ? now : { ...t, ...now }).map((b) => b.kind).join();
  ok(kinds({}) === "" && kinds({ priceUsd: 0.001 }) === "" && kinds({ output: { ...t.output, e: "number", d: "string" }, inputs: ["q", "n", "m"] }) === "", "the same tool, a lower price, a new field, a new optional input and a filled null break nothing");
  ok(kinds({ priceUsd: 0.003 }) === "price" && kinds({ priceUsd: NaN }) === "price", "a price up, or one no longer fixed, is a break");
  ok(kinds({ output: { a: "number", d: "null" } }) === "output" && kinds({ output: { a: "number", "b.x": "string", d: "null" } }) === "output" && kinds({ output: { ...t.output, a: "string" } }) === "output", "a sample field removed, renamed or retyped is a break, nested ones too");
  ok(kinds({ inputs: ["q"] }) === "input" && kinds({ required: ["q", "n"] }) === "input", "an input no longer taken, or newly required, is a break");
  ok(kinds({ settlesFirst: true }) === "charging" && kinds({ route: "GET /api/b" }) === "route" && kinds(undefined) === "gone", "payment moved before the work, another route and a removed tool are breaks");

  const excuse = { slug: "tool-a", kind: "price", what: "price 0.002 -> 0.005 USD", date: "2026-12-17", reason: "a made-up reason that is long enough to count" };
  const run = (exceptions, priceUsd = 0.005) => findings({ list: { slugs: ["tool-a"], exceptions }, then: { "tool-a": t }, now: { "tool-a": { ...t, priceUsd } } });
  ok(run([]).length === 1 && run([excuse]).length === 0, "a listed tool's price rise is found, and excused by an exception that names it");
  ok(run([excuse], 0.006).length === 1 && run([{ ...excuse, kind: "output" }]).length === 1, "an exception does not excuse another change");
  ok(listFaults({ slugs: ["b", "a"], exceptions: [excuse] }).length === 0 && listFaults({ slugs: ["a"], exceptions: [{ ...excuse, reason: "ok" }] }).length === 1 && listFaults({ slugs: [] }).length > 0, "a list is checked: slugs, and a reason on every exception");
  const open = reportLines(run([]), { publicLog: false }), shut = reportLines(run([]), { publicLog: true });
  ok(open[0].startsWith("tool-a [price]") && shut.join() === "1 change(s) to protected tools: run it locally to see which", "a local run names the change; a public log gets the count only");
  const b64 = Buffer.from(JSON.stringify({ slugs: ["a"], exceptions: [] })).toString("base64");
  ok(readList({}) === null && readList({ PROTECTED_TOOLS_JSON: b64 }).slugs[0] === "a", "the list reads raw or base64; unset is no list");
}

// ---- this tree against main
let list;
try { list = readList(); } catch { ok(false, "the private list is readable JSON"); finish(); }
if (!list) {
  console.log("not checked: no private list (PROTECTED_TOOLS_FILE or PROTECTED_TOOLS_JSON)");
  if (process.env.GITHUB_ACTIONS) console.log("::warning::Protected tools were not checked: PROTECTED_TOOLS_JSON is not set");
  finish();
}
const faults = listFaults(list);
ok(faults.length === 0, `the private list is well formed${faults.length ? `: ${faults.join("; ")}` : ""}`);
if (faults.length) finish();
const stale = process.env.PROTECTED_TOOLS_BASE ? null : mainRefusal();
const ref = stale ? null : baseRef(process.env.PROTECTED_TOOLS_BASE);
if (stale) ok(false, `${stale} (name the base with PROTECTED_TOOLS_BASE to compare without a remote)`);
else if (!ref) {
  ok(!process.env.CI, "a base commit to compare with (origin/main, main or PROTECTED_TOOLS_BASE) is readable");
  if (!process.env.CI) console.log("SKIP - no base commit readable (set PROTECTED_TOOLS_BASE)");
} else await withBaseTree(ref, "protected-tools", async (baseDir) => {
  const out = mkdtempSync(join(tmpdir(), "a402-protected-"));
  const dump = (tree, name) => {
    const file = join(out, name), slugs = join(out, "slugs.json");
    writeFileSync(slugs, JSON.stringify(list.slugs), { mode: 0o600 });
    // The child's own output could name a tool, so a public log never shows it.
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/lib/protected-tools-dump.js"), tree, slugs, file], { cwd: tree, stdio: ["ignore", "ignore", publicLog ? "ignore" : "inherit"] });
    if (r.status !== 0) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  };
  try {
    const then = dump(baseDir, "base.json"), now = dump(ROOT, "head.json");
    ok(then && now, "both trees' definitions are read");
    if (!then || !now) return;
    const unread = list.slugs.filter((s) => !then[s] && !now[s]);
    ok(unread.length === 0, `every listed tool has a definition to compare${unread.length ? ` (${publicLog ? `${unread.length} without: run it locally to see which` : unread.join(", ")})` : ""}`);
    const found = findings({ list, then, now });
    for (const l of reportLines(found, { publicLog })) console.error(`  ${l}`);
    ok(found.length === 0, `no protected tool changed in place against main${found.length ? ". Ship the change as a new version beside the old route, or add an exception to the private list" : ""}`);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
finish();
