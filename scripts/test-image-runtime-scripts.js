#!/usr/bin/env node
// The Dockerfile used to `COPY scripts ./scripts`, which shipped ~90 test files
// into the production image and put a cache-busting layer in front of every
// layer below it - and a test-only edit is the most common change in this repo,
// so almost every deploy rebuilt from that point down.
//
// It now copies only the files the SERVER needs at runtime, by name. That is
// faster and smaller, and it is also a trapdoor: adding a runtime import from
// scripts/ and forgetting the Dockerfile produces an image that passes every
// test here and crashes on boot in production, where the file is absent.
//
// So the required set is DERIVED from the source, never listed. Anything src/,
// worker/ or start.js reaches for under scripts/ must be copied.
import "./lib/offline-stores.js"; // a stats store of its own (scripts/test-stats-store-hygiene.js)
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error("FAIL:", m); } };
const root = new URL("../", import.meta.url);
const dockerfile = readFileSync(new URL("Dockerfile", root), "utf8");

// Every file under a runtime directory, recursively.
const walk = (dir, acc = []) => {
  let entries = [];
  try { entries = readdirSync(new URL(dir, root)); } catch { return acc; }
  for (const e of entries) {
    const rel = `${dir}${e}`;
    let st; try { st = statSync(new URL(rel, root)); } catch { continue; }
    if (st.isDirectory()) walk(`${rel}/`, acc);
    else if (rel.endsWith(".js")) acc.push(rel);
  }
  return acc;
};
const runtimeFiles = [...walk("src/"), ...walk("worker/"), "start.js"].filter((f) =>
  existsSync(new URL(f, root)));
ok(runtimeFiles.length > 50, `expected the runtime source tree, found ${runtimeFiles.length} files`);

// Static imports, dynamic imports, and readFileSync(new URL(...)) all count -
// the last one is how /demo.js is served, and a name-only scan would miss it.
const REFS = [
  /from\s+["'][^"']*\/scripts\/([\w.-]+\.js)["']/g,
  /import\s*\(\s*["'][^"']*\/scripts\/([\w.-]+\.js)["']\s*\)/g,
  /new URL\(\s*["'][^"']*\/scripts\/([\w.-]+\.js)["']/g,
  // path.join(..., "scripts", "x.js") / resolve(...) and a bare "scripts/x.js"
  // string handed to readFileSync - the shapes a name-only scan of the three
  // above would miss (raised in the 2026-08-25 review; no instance today).
  /["']scripts["']\s*,\s*["']([\w.-]+\.js)["']/g,
  /readFileSync\(\s*["'](?:\.\/)?scripts\/([\w.-]+\.js)["']/g,
];
const needed = new Map(); // file -> where it was referenced
for (const f of runtimeFiles) {
  const src = readFileSync(new URL(f, root), "utf8");
  for (const re of REFS) {
    for (const m of src.matchAll(re)) if (!needed.has(m[1])) needed.set(m[1], f);
  }
}
ok(needed.size > 0, "detector found no scripts/ references at all - it has gone blind");
// A runtime script's own relative imports ship too (a copied file that imports
// a sibling the image lacks crashes on boot). Followed transitively.
const SIBLING = [
  /from\s+["']\.\/([\w.-]+\.js)["']/g,
  /import\s*\(\s*["']\.\/([\w.-]+\.js)["']\s*\)/g,
];
for (const queue = [...needed.keys()]; queue.length;) {
  const file = queue.shift();
  let src = "";
  try { src = readFileSync(new URL(`scripts/${file}`, root), "utf8"); } catch { continue; }
  for (const re of SIBLING) {
    for (const m of src.matchAll(re)) if (!needed.has(m[1])) { needed.set(m[1], `scripts/${file}`); queue.push(m[1]); }
  }
}

for (const [file, where] of needed) {
  // Escape EVERY regex metacharacter, not only '.'. The capture pattern admits
  // [\w.-] so '-' is the only other char that can appear, and it is inert here,
  // but a partial escape is the shape CodeQL flags (js/incomplete-sanitization)
  // and it is right to: the next person to widen the capture would silently
  // inherit a regex injection. Escape fully and the class is closed.
  const esc = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  ok(new RegExp(`COPY[^\\n]*scripts/${esc}`).test(dockerfile),
    `${where} uses scripts/${file} at runtime but the Dockerfile does not COPY it - ` +
    "the image boots without it and crashes in production");
}

// OPERATOR SCRIPTS. A script a runbook runs inside the production container
// says so in its header ("Runs in the production image"); the image carries
// exactly those beside the runtime set above. Each one's imports must resolve
// in the image: a sibling or scripts/lib file is copied too, a src/ module
// exists (src/ is copied whole), and a package is a production dependency
// (the image installs with --omit=dev).
const OPERATOR_MARK = /^\/\/ Runs in the production image\b/m;
const scriptFiles = readdirSync(new URL("scripts/", root)).filter((f) => /\.(m?js)$/.test(f));
const marked = scriptFiles.filter((f) => OPERATOR_MARK.test(readFileSync(new URL(`scripts/${f}`, root), "utf8").split("\n").slice(0, 60).join("\n")));
ok(marked.includes("card-reversal-backfill.js") && marked.includes("erase-subject.js"), `the operator scripts a runbook runs in production are marked (${marked.join(", ")})`);
const copied = [...dockerfile.matchAll(/^COPY ([^\n]*) \.\/scripts\/$/gm)].flatMap((m) => m[1].split(/\s+/)).filter((x) => x.startsWith("scripts/")).map((x) => x.slice("scripts/".length));
for (const f of marked) ok(copied.includes(f), `scripts/${f} is marked to run in the production image but the Dockerfile does not COPY it`);
const BUILD_TIME = new Set(["fetch-tessdata.js"]); // run by a RUN step while the image builds
for (const f of copied) ok(needed.has(f) || marked.includes(f) || BUILD_TIME.has(f), `the Dockerfile copies scripts/${f}, which is neither a runtime dependency, a build step nor a marked operator script`);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const prodDeps = new Set(Object.keys(pkg.dependencies || {}));
const SPEC = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;
const operatorClosure = new Set();
for (const queue = marked.map((f) => `scripts/${f}`); queue.length;) {
  const file = queue.shift();
  if (operatorClosure.has(file)) continue;
  operatorClosure.add(file);
  let text = "";
  try { text = readFileSync(new URL(file, root), "utf8"); } catch { ok(false, `${file} is imported by an operator script and does not exist`); continue; }
  for (const m of text.matchAll(SPEC)) {
    const spec = m[1];
    if (spec.startsWith("node:")) continue;
    if (spec.startsWith(".")) {
      const target = new URL(spec, new URL(file, root)).pathname.slice(new URL(".", root).pathname.length);
      if (target.startsWith("src/")) { ok(existsSync(new URL(target, root)), `${file} imports ${target}, which does not exist`); continue; }
      if (target.startsWith("scripts/")) {
        ok(new RegExp(`COPY[^\\n]*${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(dockerfile), `${file} imports ${target}, which the Dockerfile does not COPY`);
        queue.push(target);
        continue;
      }
      ok(false, `${file} imports ${target}, outside src/ and scripts/`);
      continue;
    }
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
    ok(prodDeps.has(name), `${file} imports the package ${name}, which is not a production dependency (the image installs with --omit=dev)`);
  }
}
// The hosted service builds from this Dockerfile, and its build context is
// the repository less what .dockerignore names: a COPY of an ignored file
// fails the build. A marked operator script, a runtime script or a scripts/
// file either imports must not be ignored there. Patterns read as
// .dockerignore reads them: a path, a directory and everything under it,
// * within one segment, ** across any, ! taking a path back.
{
  const lines = readFileSync(new URL(".dockerignore", root), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const reOf = (g) => new RegExp(`^${g.replace(/^\/+|\/+$/g, "").split("**").map((p) => p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}(/.*)?$`);
  const excluded = (path) => {
    let out = false;
    for (const l of lines) { const neg = l.startsWith("!"); if (reOf(neg ? l.slice(1) : l).test(path)) out = !neg; }
    return out;
  };
  const shipped = [...operatorClosure].filter((f) => f.startsWith("scripts/")).concat([...needed.keys()].map((f) => `scripts/${f}`));
  const left = shipped.filter(excluded);
  ok(shipped.length >= 4 && left.length === 0, `.dockerignore leaves out of the build context a script the image must carry: ${left.join(", ")}`);
  ok(excluded("node_modules/x.js") && excluded("docs/runbook.md") && !excluded("src/server.js"), "control: the .dockerignore reader leaves out node_modules and docs, and keeps src/");
}
// The command each operator script's header gives runs on that image: it
// names the script itself, and gosu, which the Dockerfile installs.
for (const f of marked) {
  const head = readFileSync(new URL(`scripts/${f}`, root), "utf8").split("\n").slice(0, 60).join("\n");
  ok(head.includes(`gosu node node scripts/${f}`) && /apt-get install[^\n]*\bgosu\b/.test(dockerfile), `scripts/${f}'s header gives the command the image runs it with (gosu node node scripts/${f}), and the Dockerfile installs gosu`);
}
// Mutation control for the closure: a script importing a scripts/lib file
// the image lacks, or a dev-only package, would be caught.
ok(!/COPY[^\n]*scripts\/lib\/offline-stores\.js/.test(dockerfile) && Object.keys(pkg.devDependencies || {}).some((d) => !prodDeps.has(d)), "control: the image lacks scripts/lib files and dev packages, so the closure check has something to catch");

// And the wholesale copy must not come back: it is what made every test edit
// invalidate the image.
ok(!/COPY\s+scripts\s+\.\/scripts\s*$/m.test(dockerfile),
  "Dockerfile copies the whole scripts/ directory again - every test edit rebuilds the image from there down");

// Mutation control: the detector must see each reference shape it claims to.
const probe = (s) => REFS.some((re) => [...s.matchAll(re)].length > 0);
ok(probe('import { x } from "../scripts/revenue-scan-solana.js";'), "blind to static imports");
ok(probe('await import("../scripts/thing.js")'), "blind to dynamic imports");
ok(probe('readFileSync(new URL("../scripts/demo-payment.js", import.meta.url))'), "blind to readFileSync(new URL())");

console.log(`${pass} passed, ${fail} failed (${needed.size} runtime script(s): ${[...needed.keys()].join(", ")})`);
process.exit(fail ? 1 : 0);
