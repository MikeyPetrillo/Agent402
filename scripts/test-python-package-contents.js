#!/usr/bin/env node
// The Python packages ship their type marker and leave the repository's test
// script out of the source distribution. Offline: reads each pyproject.toml
// and the package folder; no build tool is run.
//   1. the import package holds an empty py.typed (PEP 561), inside the
//      folder the wheel target packages, so a type checker reads the inline
//      annotations;
//   2. the sdist target excludes /test.py, and nothing force-includes it;
//   3. the module's public functions carry return annotations (a py.typed
//      over untyped code would promise types that are not there).
//   node scripts/test-python-package-contents.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

/** The value of `key = [...]` or `key = "..."` under one [table] of a TOML text. */
export function tomlValue(text, table, key) {
  const start = text.split("\n").findIndex((l) => l.trim() === `[${table}]`);
  if (start < 0) return null;
  for (const line of text.split("\n").slice(start + 1)) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`));
    if (m) { try { return JSON.parse(m[1].trim()); } catch { return m[1].trim(); } }
  }
  return null;
}

// Control: the reader finds a value under its own table only.
{
  const t = '[a]\nexclude = ["/x"]\n[b]\nother = 1\n';
  ok(JSON.stringify(tomlValue(t, "a", "exclude")) === '["/x"]' && tomlValue(t, "b", "exclude") === null && tomlValue(t, "c", "exclude") === null, "control: a value is read from its own table only");
}

const dirs = readdirSync(join(ROOT, "adapters")).map((d) => `adapters/${d}`).filter((d) => existsSync(join(ROOT, d, "pyproject.toml")));
ok(dirs.length >= 2, `the Python packages are found (${dirs.join(", ")})`);
for (const d of dirs) {
  const toml = readFileSync(join(ROOT, d, "pyproject.toml"), "utf8");
  const packages = tomlValue(toml, "tool.hatch.build.targets.wheel", "packages");
  ok(Array.isArray(packages) && packages.length === 1, `${d}: the wheel target names one import package`);
  const pkg = Array.isArray(packages) ? packages[0] : "";
  const marker = join(ROOT, d, pkg, "py.typed");
  ok(pkg && existsSync(marker) && statSync(marker).size === 0, `${d}: ${pkg}/py.typed exists and is empty`);
  const exclude = tomlValue(toml, "tool.hatch.build.targets.sdist", "exclude");
  ok(Array.isArray(exclude) && exclude.includes("/test.py"), `${d}: the sdist target excludes /test.py`);
  ok(existsSync(join(ROOT, d, "test.py")), `${d}: control, test.py exists beside the package (the exclusion has something to exclude)`);
  ok(!/force-include/.test(toml) && !/^\s*include\s*=/m.test(toml), `${d}: nothing force-includes a file back into a distribution`);
  const src = pkg ? readFileSync(join(ROOT, d, pkg, "__init__.py"), "utf8") : "";
  // A public function's signature runs from its `def` line to the first line
  // that ends the header with a colon.
  const lines = src.split("\n");
  const publicDefs = [];
  lines.forEach((line, i) => {
    const m = line.match(/^def ([a-z][A-Za-z0-9_]*)\(/);
    if (!m) return;
    let header = "";
    for (let j = i; j < lines.length; j++) { header += lines[j]; if (/:\s*$/.test(lines[j])) break; }
    publicDefs.push({ name: m[1], typed: /\)\s*->\s*[^:]+:\s*$/.test(header) });
  });
  const untyped = publicDefs.filter((f) => !f.typed).map((f) => f.name);
  ok(publicDefs.length >= 1 && untyped.length === 0, `${d}: every public module function declares its return type${untyped.length ? `; missing: ${untyped.join(", ")}` : ""}`);
}

console.log(`\ntest-python-package-contents: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
