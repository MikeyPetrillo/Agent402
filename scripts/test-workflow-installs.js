#!/usr/bin/env node
// A workflow job that runs one of our scripts installs what that script
// imports. The 402 Index price sync and the outside listings check run on a
// runner with no packages installed; in December 2026 a shared module they
// read began to import the state database, and with it the `pg` package, so the
// sync ended at ERR_MODULE_NOT_FOUND after each release while every suite here
// (which runs with the packages installed) passed.
//
// For every job of every workflow, each `node <script>` line (and each
// `--import <file>` preload) is followed through its static imports. A package
// reached that way must be installed by an earlier step of the same job: an
// `npm ci`/`npm install` with the package in the lockfile, or a line that
// names it.
//
//   node scripts/test-workflow-installs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { load } from "js-yaml";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The imports are read by the engine's own parser (vm.SourceTextModule, behind a
// flag), so a code sample inside a string is never taken for one. The suite
// starts itself again with the flag.
if (typeof vm.SourceTextModule !== "function") {
  const r = spawnSync(process.execPath, ["--no-warnings", "--experimental-vm-modules", fileURLToPath(import.meta.url)], { stdio: "inherit", env: { ...process.env, WORKFLOW_INSTALLS_CHILD: "1" }, timeout: 120_000 });
  process.exit(process.env.WORKFLOW_INSTALLS_CHILD ? 1 : (r.status ?? 1));
}
const importsMemo = new Map();
/** What a file imports statically: [] for a CommonJS file or one that does not parse as a module. */
function importsOf(file) {
  let list = importsMemo.get(file);
  if (!list) {
    try { list = new vm.SourceTextModule(readFileSync(file, "utf8").replace(/^#!.*/, ""), { identifier: file }).moduleRequests.map((r) => r.specifier); } catch { list = []; }
    importsMemo.set(file, list);
  }
  return list;
}
const packageOf = (spec) => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

const packagesMemo = new Map();
/** Packages a script needs before its first line runs: Map(package -> the import chain to it). */
function packagesOf(file, root) {
  if (packagesMemo.has(file)) return packagesMemo.get(file);
  const out = new Map(), seen = new Set([file]), queue = [[file, [relative(root, file)]]];
  while (queue.length) {
    const [f, chain] = queue.shift();
    for (const spec of importsOf(f)) {
      if (/^\.{1,2}\//.test(spec)) {
        const next = resolve(dirname(f), spec);
        if (!seen.has(next) && existsSync(next)) { seen.add(next); queue.push([next, [...chain, relative(root, next)]]); }
      } else if (!spec.startsWith("node:") && !spec.startsWith("#") && !builtinModules.includes(spec) && !out.has(packageOf(spec))) out.set(packageOf(spec), chain);
    }
  }
  packagesMemo.set(file, out);
  return out;
}

const INSTALL = /\bnpm (?:ci|install|i)\b[^\n&|;]*/g;
const NODE_LINE = /\bnode\s+([^\n|;&]*)/g;
/** The repository files a run block hands to node: its scripts and its preloads. */
function scriptsOf(run) {
  const out = [];
  for (const [, args] of run.replace(/\\\n/g, " ").matchAll(NODE_LINE)) {
    const words = args.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
    for (let i = 0; i < words.length; i++) {
      if (words[i] === "--import" || words[i] === "-r" || words[i] === "--require") { out.push(words[++i] || ""); continue; }
      if (/^--import=/.test(words[i])) { out.push(words[i].slice(9)); continue; }
      if (/^-(?:e|p)$|^--(?:eval|print|input-type)/.test(words[i])) break;
      if (words[i].startsWith("-")) continue;
      out.push(words[i]);
      break;
    }
  }
  return out.filter((f) => /^[\w./-]+\.m?js$/.test(f)).map((f) => f.replace(/^\.\//, ""));
}

/** The name of a package installed from a directory of this repository (`npm install ../../client`). */
const localName = (root, dir) => { try { return JSON.parse(readFileSync(join(root, dir.replace(/^(?:\.\.?\/)+/, ""), "package.json"), "utf8")).name; } catch { return dir; } };

/** Each script a workflow's job runs before its packages are installed. */
export function installGaps(text, { root, installed }) {
  const gaps = [], ran = [];
  for (const [job, def] of Object.entries((load(text) || {}).jobs || {})) {
    const have = new Set();
    for (const step of def?.steps || []) {
      const run = String(step?.run || "");
      // Installs and scripts in the order the block runs them.
      const events = [...run.matchAll(INSTALL)].map((m) => ({ at: m.index, install: m[0] }));
      const lines = run.split("\n");
      let at = 0;
      for (const line of lines) { if (!/^\s*#/.test(line)) for (const f of scriptsOf(line)) events.push({ at, script: f }); at += line.length + 1; }
      for (const e of events.sort((a, b) => a.at - b.at)) {
        if (e.install) {
          const words = e.install.split(/\s+/).slice(2);
          const named = words.filter((w) => !w.startsWith("-") && /^[@.a-z0-9]/i.test(w)).map((w) => (w.startsWith(".") ? localName(root, w) : w.replace(/(?!^)@[^/]*$/, "")));
          for (const n of named) have.add(n);
          // An install at the root brings the whole lockfile, the packages of packages too.
          if (!words.some((w) => w === "-g" || w === "--global")) for (const n of installed) have.add(n);
          continue;
        }
        const file = join(root, step["working-directory"] || def?.defaults?.run?.["working-directory"] || "", e.script);
        if (!existsSync(file)) continue;
        ran.push(e.script);
        for (const [pkg, chain] of packagesOf(file, root)) if (!have.has(pkg)) gaps.push({ job, script: e.script, pkg, chain });
      }
    }
  }
  return { gaps, ran };
}

const installed = Object.keys(JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")).packages).filter((k) => /^node_modules\/(?:@[^/]+\/)?[^/]+$/.test(k)).map((k) => k.slice("node_modules/".length));

// ---- controls: the gap that shipped, and its fixes ---------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "workflow-installs-"));
  try {
    mkdirSync(join(dir, "scripts")); mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "scripts/sync.js"), 'import { a } from "../src/a.js";\n');
    writeFileSync(join(dir, "src/a.js"), 'import { join } from "node:path";\nimport {\n  b,\n} from "./b.js";\nexport const a = b;\n');
    writeFileSync(join(dir, "src/b.js"), 'import pg from "pg";\nexport const b = pg;\n');
    writeFileSync(join(dir, "scripts/plain.js"), 'import { readFileSync } from "node:fs";\nconst lazy = () => import("pg");\n');
    const wf = (...runs) => `jobs:\n  sync:\n    steps:\n${runs.map((r) => `      - run: ${JSON.stringify(r)}\n`).join("")}`;
    const read = (...runs) => installGaps(wf(...runs), { root: dir, installed: ["pg"] }).gaps;
    const bare = read("set +e\nnode scripts/sync.js\ncode=$?");
    ok(bare.length === 1 && bare[0].pkg === "pg" && bare[0].chain.join(">") === "scripts/sync.js>src/a.js>src/b.js", "control: a script whose third file imports a package, in a job that installs nothing, is a gap, with the chain to it");
    ok(read("npm ci --ignore-scripts", "node scripts/sync.js").length === 0 && read("npm install --no-save pg@8.1.0", "node scripts/sync.js").length === 0, "control: an install step before it closes the gap");
    ok(read("node scripts/sync.js", "npm ci").length === 1, "control: an install after the script does not");
    ok(read("node --import ./scripts/sync.js scripts/plain.js").length === 1, "control: a preload is followed too");
    ok(read("node scripts/plain.js").length === 0, "control: a script that reaches a package only when it asks for it later is no gap");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- every workflow ----------------------------------------------------------
{
  const WF = join(ROOT, ".github/workflows");
  const files = readdirSync(WF).filter((f) => /\.ya?ml$/.test(f)).sort();
  let scripts = 0;
  const bad = [], perFile = new Map();
  for (const f of files) {
    const text = f === "deploy.yml" ? expandedDeployWorkflow() : readFileSync(join(WF, f), "utf8");
    const { gaps, ran } = installGaps(text, { root: ROOT, installed });
    scripts += ran.length; perFile.set(f, ran);
    for (const g of gaps) bad.push(`${f} (${g.job}) runs ${g.script} with no ${g.pkg} installed: ${g.chain.join(" > ")}`);
  }
  ok(files.length >= 60 && scripts >= 200, `every workflow is read (${files.length} files, ${scripts} script runs)`);
  ok(perFile.get("index402-sync.yml")?.includes("scripts/index402-sync.js") && perFile.get("outside-listings.yml")?.includes("scripts/outside-listings-check.js"), "the two checks that failed this way are among them");
  ok(bad.length === 0, `every job installs what its scripts import${bad.length ? `:\n    ${bad.join("\n    ")}` : ""}`);
}

console.log(`\ntest-workflow-installs: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
