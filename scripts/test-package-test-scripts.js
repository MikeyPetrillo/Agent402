#!/usr/bin/env node
// Every published package has a `test` script that exists and runs (offline):
//   - it is the one guarded form (scripts/lib/package-test-script.js): in a
//     checkout it runs the package's test files in order, in an installed
//     package (which ships no test file) it prints one line and exits 0;
//   - every file it names is in the tree, ships in no package, and is run by
//     CI (named in deploy.yml or a lane);
//   - every package a test file imports by name is one its own package.json
//     declares (or one the file installs itself), so `npm install && npm test`
//     in the package folder resolves them. A suite that reads the repository
//     (../src, ../scripts) is held to the repository's manifest too;
//   - the script is run for real: in a folder holding only the package.json
//     (the installed case) for every package, and on stub files for the
//     order, the stop at the first failure and its exit code;
//   - each Python package's test.py is in the tree and run by CI.
//   node scripts/test-package-test-scripts.js
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";
import { publishedPackageDirs } from "./lib/published-packages.js";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";
import { guardedTestScript, testFilesOf, SKIP_LINE } from "./lib/package-test-script.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const ci = expandedDeployWorkflow() + readdirSync(join(ROOT, "scripts/ci/lanes")).map((f) => readFileSync(join(ROOT, "scripts/ci/lanes", f), "utf8")).join("\n");
const rootPkg = readJson(join(ROOT, "package.json"));
const declared = (pkg) => new Set(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((f) => Object.keys(pkg[f] || {})).concat(pkg.name));
const BUILTIN = new Set(builtinModules);
const packageOf = (spec) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

/** The import specifiers a source file names (static, dynamic and re-export). */
export function specifiersOf(source) {
  const out = new Set();
  for (const m of source.matchAll(/(?:^|[\s;(])(?:import|export)\s[^"'`;]*?from\s*["']([^"']+)["']/g)) out.add(m[1]);
  for (const m of source.matchAll(/(?:^|[\s;(])import\s*["']([^"']+)["']/g)) out.add(m[1]);
  for (const m of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.add(m[1]);
  return [...out];
}
/** The packages a file installs for itself (an `npm install a@1 b@2 ...` it runs). */
export function selfInstalled(source) {
  const out = new Set();
  for (const m of source.matchAll(/npm install ([^"'`]+)/g)) {
    for (const word of m[1].split(/\s+/)) {
      if (!word || word.startsWith("-") || word.startsWith(".") || word.startsWith("$")) continue;
      const at = word.lastIndexOf("@");
      out.add(at > 0 ? word.slice(0, at) : word);
    }
  }
  return out;
}

// An import a suite makes only when the built-in it tries first is missing.
const FALLBACK_ONLY = { "tollbooth/features.test.js": ["better-sqlite3"] }; // after node:sqlite, which every supported Node has

/** The packages a package's test files import that `npm install` in its
 *  folder does not give them, as "file: specifier". */
function undeclaredImports(dir, pkg, files) {
  const own = declared(pkg);
  const undeclared = [];
  for (const f of files) {
    if (!existsSync(join(ROOT, dir, f))) continue;
    const source = readFileSync(join(ROOT, dir, f), "utf8");
    const specs = specifiersOf(source);
    // A suite that reads the repository above its own folder runs in a
    // checkout with the repository's dependencies installed.
    const readsRepo = specs.some((s) => s.startsWith("..") && !s.includes("node_modules/") && !normalize(join(dir, dirname(f), s)).startsWith(normalize(dir) + "/"));
    const allowed = new Set([...own, ...selfInstalled(source), ...(FALLBACK_ONLY[`${dir}/${f}`] || []), ...(readsRepo ? declared(rootPkg) : [])]);
    for (const s of specs) {
      // A fixed path into one node_modules is there only in one layout.
      if (s.includes("node_modules/")) { undeclared.push(`${f}: ${s} (a path into node_modules: resolve the package by name)`); continue; }
      if (s.startsWith(".") || s.startsWith("/") || s.startsWith("node:") || s.startsWith("file:") || BUILTIN.has(s)) continue;
      if (!allowed.has(packageOf(s))) undeclared.push(`${f}: ${s}`);
    }
  }
  return undeclared;
}

const dirs = publishedPackageDirs();
ok(dirs.length >= 16, `the publish job ships ${dirs.length} packages`);

const work = mkdtempSync(join(tmpdir(), "a402-package-test-scripts-"));
try {
  for (const dir of dirs) {
    const pkg = readJson(join(ROOT, dir, "package.json"));
    const script = pkg.scripts?.test;
    const files = testFilesOf(script);
    ok(typeof script === "string" && Array.isArray(files) && files.length > 0, `${dir}: has a test script that names its test files`);
    if (!files) continue;
    ok(script === guardedTestScript(files), `${dir}: the test script is the guarded form (node scripts/lib/package-test-script.js --write)`);
    const missing = files.filter((f) => !existsSync(join(ROOT, dir, f)));
    ok(missing.length === 0, `${dir}: every test file it names is in the tree${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
    const shipped = files.filter((f) => (pkg.files || []).includes(f));
    ok(shipped.length === 0, `${dir}: no test file ships in the package`);
    const unrun = files.filter((f) => !ci.includes(`${dir}/${f}`));
    ok(unrun.length === 0, `${dir}: CI runs every test file${unrun.length ? ` (not named in deploy.yml or a lane: ${unrun.join(", ")})` : ""}`);

    const undeclared = undeclaredImports(dir, pkg, files);
    ok(undeclared.length === 0, `${dir}: every package its tests import is declared in its package.json${undeclared.length ? ` (undeclared: ${undeclared.join("; ")})` : ""}`);

    // The installed case, for real: only the package.json is there.
    const installed = join(work, dir.replace(/\//g, "_"));
    spawnSync(process.execPath, ["-e", `require("node:fs").mkdirSync(${JSON.stringify(installed)}, { recursive: true })`]);
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, type: pkg.type, scripts: { test: script } }));
    const r = spawnSync(script, { cwd: installed, shell: true, encoding: "utf8" });
    ok(r.status === 0 && r.stdout.trim() === SKIP_LINE && !r.stderr.trim(), `${dir}: in an installed package the test script says it is skipped and exits 0 (exit ${r.status}: ${(r.stdout + r.stderr).trim().slice(0, 160)})`);
  }

  // Control: the same read without the paywall package's devDependencies
  // names what its suites import (the state this check was written for).
  {
    const pkg = readJson(join(ROOT, "tollbooth/package.json"));
    const without = undeclaredImports("tollbooth", { ...pkg, devDependencies: {}, peerDependencies: {} }, testFilesOf(pkg.scripts.test));
    ok(without.some((u) => u.endsWith("@x402/express")) && without.some((u) => u.endsWith(": mppx")), `control: without its devDependencies the paywall package's suites import undeclared packages (${without.length})`);
  }

  // The form itself, on stub files.
  const stub = join(work, "stub");
  spawnSync(process.execPath, ["-e", `require("node:fs").mkdirSync(${JSON.stringify(stub)}, { recursive: true })`]);
  writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "stub", type: "module" }));
  writeFileSync(join(stub, "a.js"), 'console.log("A");');
  writeFileSync(join(stub, "b.js"), 'console.log("B"); process.exit(3);');
  writeFileSync(join(stub, "c.js"), 'console.log("C");');
  const run = (files) => spawnSync(guardedTestScript(files), { cwd: stub, shell: true, encoding: "utf8" });
  const good = run(["a.js", "c.js"]);
  ok(good.status === 0 && good.stdout === "A\nC\n", "the form runs each file in order, each as its own process");
  const bad = run(["a.js", "b.js", "c.js"]);
  ok(bad.status === 3 && bad.stdout === "A\nB\n", `a failing file stops the run with its own exit code (exit ${bad.status})`);
  ok(JSON.stringify(testFilesOf(guardedTestScript(["test.js", "edge.test.js"]))) === '["test.js","edge.test.js"]' && JSON.stringify(testFilesOf("node test.js && node x/y.js")) === '["test.js","x/y.js"]' && testFilesOf("jest") === null, "testFilesOf reads the guarded form and a plain node chain, and nothing else");
  let threw = false; try { guardedTestScript(["a.js'; rm -rf"]); } catch { threw = true; }
  ok(threw, "a file name that is not a plain .js path is refused");
  ok(JSON.stringify(specifiersOf('import a from "x";\nimport { b } from "@s/y/z";\nconst c = await import("w/sub");\nexport { d } from "./local.js";\n// a "quoted" word\nimport "side";')) === '["x","@s/y/z","./local.js","side","w/sub"]', "specifiersOf reads static, side-effect, re-export and dynamic imports");
  ok([...selfInstalled('execSync("npm install @g/adk@2.0.0 zod@4.6.5 --no-save --silent", o)')].join(",") === "@g/adk,zod", "selfInstalled reads the packages a suite installs for itself");

  // The Python packages.
  const py = readdirSync(join(ROOT, "adapters")).filter((d) => existsSync(join(ROOT, "adapters", d, "pyproject.toml")));
  ok(py.length >= 2, `the Python packages are read (${py.join(", ")})`);
  for (const d of py) ok(existsSync(join(ROOT, "adapters", d, "test.py")) && ci.includes(`adapters/${d}/test.py`), `adapters/${d}: test.py is in the tree and CI runs it`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
