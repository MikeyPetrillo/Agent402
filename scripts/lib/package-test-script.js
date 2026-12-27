// The `test` script of a published package.
//
// A package ships its runtime files, not its tests (`files`), so the plain
// "node test.js" fails inside an installed copy with a module-not-found stack.
// Every published package's script is this one form instead: with the first
// test file present (a checkout) it runs each file in order as its own process
// and stops at the first failure with that file's exit code; without it (an
// installed package) it prints one line and exits 0. No shipped file, no
// dependency, and the same text on every shell npm runs scripts in (double
// quotes outside, single quotes inside).
//
//   node scripts/lib/package-test-script.js --write   # rewrite every package.json's script from its own file list
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const SKIP_LINE = "skipped: these tests run from the Agent402 source repository and are not in the installed package";

/** The script for a list of test files (relative to the package folder). */
export function guardedTestScript(files) {
  if (!Array.isArray(files) || !files.length || files.some((f) => typeof f !== "string" || !/^[A-Za-z0-9._/-]+\.js$/.test(f))) throw new TypeError("guardedTestScript takes a non-empty list of .js file names");
  const list = `[${files.map((f) => `'${f}'`).join(",")}]`;
  return `node -e "const t=${list};if(!require('node:fs').existsSync(t[0])){console.log('${SKIP_LINE}');process.exit(0)}for(const f of t){const r=require('node:child_process').spawnSync(process.execPath,[f],{stdio:'inherit'});if(r.status!==0)process.exit(r.status||1)}"`;
}

/** The test files a script names: from the guarded form, or from a plain
 *  "node a.js && node b.js" chain; null when it is neither. */
export function testFilesOf(script) {
  const s = String(script || "");
  const guarded = /^node -e "const t=\[([^\]]*)\];/.exec(s);
  if (guarded) return guarded[1].split(",").map((x) => x.trim().replace(/^'|'$/g, "")).filter(Boolean);
  const parts = s.split("&&").map((x) => x.trim());
  const files = parts.map((p) => /^node ([A-Za-z0-9._/-]+\.js)$/.exec(p)?.[1]);
  return files.length && files.every(Boolean) ? files : null;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href && process.argv.includes("--write")) {
  const { publishedPackageDirs } = await import("./published-packages.js");
  for (const dir of publishedPackageDirs()) {
    const path = join(ROOT, dir, "package.json");
    const text = readFileSync(path, "utf8");
    const pkg = JSON.parse(text);
    const files = testFilesOf(pkg.scripts?.test);
    if (!files) { console.log(`${dir}: no test script this form reads; left as is`); continue; }
    const next = guardedTestScript(files);
    if (pkg.scripts.test === next) continue;
    // Replace the one value in place, so the file keeps its own layout.
    const at = text.indexOf(`"test": ${JSON.stringify(pkg.scripts.test)}`);
    if (at < 0) { console.log(`${dir}: the test script is not written as one line; left as is`); continue; }
    writeFileSync(path, text.slice(0, at) + `"test": ${JSON.stringify(next)}` + text.slice(at + `"test": ${JSON.stringify(pkg.scripts.test)}`.length));
    console.log(`${dir}: test script rewritten (${files.join(", ")})`);
  }
}
