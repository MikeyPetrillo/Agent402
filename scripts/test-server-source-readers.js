// A script that reads src/server.js (or src/x402-index.js) for its text reads
// it through scripts/lib/server-source.js, so code moved into a src/server/
// module behind an `// @inline` marker is still where the script looks.
//
// 1. No script under scripts/ reads either file directly (a readFileSync whose
//    path names it, or a constant naming it that a readFileSync then reads),
//    except the listed ones, which read the file to edit a copy of it or to
//    read the file as a file.
// 2. serverSource() inlines a marked module at its marker on a fixture tree,
//    refuses a module without its marks, and reads the real tree: every
//    src/server/*.js module is inlined exactly once, and the inlined text
//    holds no marker.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { REPO_ROOT, serverSource, indexSource, inlinedModules, inlinedSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Scripts allowed to read the files directly, each with its reason.
const DIRECT_READERS = new Map([
  ["scripts/lib/server-source.js", "the helper itself"],
  ["scripts/split-equivalence.js", "reads a tree that may predate the helper, and edits a copy to prove it catches a change"],
  ["scripts/test-server-source-readers.js", "this guard: its controls name the direct forms, and it compares the helper with the file"],
  ["scripts/test-crash-containment.js", "edits src/x402-index.js in a tree copy it then boots"],
  ["scripts/test-seller-tool-cap.js", "edits src/x402-index.js in a tree copy it then boots"],
  ["scripts/test-per-request-pricing.js", "edits src/x402-index.js in a tree copy it then imports"],
  ["scripts/test-per-request-requote.js", "edits src/x402-index.js in a tree copy it then imports"],
]);

const PATH_TEXT = /(?:src\/(?:server|x402-index)\.js|"src",\s*"(?:server|x402-index)\.js"|new URL\("(?:server|x402-index)\.js",)/;
const HELPER_PATH = /src\/\$\{|"src",\s*[\w$]+\s*\)/;
const HELPER_ARG = /^\s*["'`](?:server|x402-index)\.js["'`]\s*$/;
/** Direct reads in one file's text: [line, text] pairs. */
export function directReads(text) {
  const hits = [];
  const lines = text.split("\n");
  // A constant that names the file, read later by name.
  const named = new Set();
  for (const m of text.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*([^;\n]*)/g)) if (PATH_TEXT.test(m[2])) named.add(m[1]);
  // A helper that reads a file of src/ by a name it is handed
  // (`const src = (f) => readFileSync(new URL(\`../src/${f}\`, ...), "utf8")`),
  // later called with "server.js" or "x402-index.js".
  const helpers = new Set();
  for (const m of text.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?\(?\s*[\w$]+\s*\)?\s*=>\s*([^\n]*)/g)) if (/read/i.test(m[2]) && HELPER_PATH.test(m[2])) helpers.add(m[1]);
  for (const m of text.matchAll(/function\s+([\w$]+)\s*\(\s*[\w$]+\s*\)\s*\{([^\n]*)/g)) if (/read/i.test(m[2]) && HELPER_PATH.test(m[2])) helpers.add(m[1]);
  lines.forEach((l, i) => {
    // A call that reads text: a read-named function, or any function handed a
    // text encoding (an alias such as rf(path, "utf8")).
    // The arguments are read by a lookahead, so a call nested in another
    // call's arguments is reached too.
    for (const m of l.matchAll(/(?<![\w$])([\w$]+)\((?=([^\n]*))/g)) {
      // The call's arguments: up to the paren that closes it.
      let depth = 0, args = "";
      for (const ch of m[2]) {
        if (ch === "(") depth++;
        if (ch === ")") { if (depth === 0) break; depth--; }
        args += ch;
      }
      let d = 0, first = "";
      for (const ch of args) { if (ch === "(") d++; if (ch === ")") d--; if (ch === "," && d === 0) break; first += ch; }
      const reads = /read/i.test(m[1]) || /^\s*[^,]*,\s*["']utf-?8["']/.test(args.slice(first.length - 1 < 0 ? 0 : first.length - 1));
      if (reads && (PATH_TEXT.test(first) || named.has(first.trim()))) { hits.push([i + 1, l.trim()]); break; }
      if (helpers.has(m[1]) && HELPER_ARG.test(first)) { hits.push([i + 1, l.trim()]); break; }
    }
  });
  return hits;
}

// Live controls: the detector flags each direct form and passes the helper.
ok(directReads(`const s = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");`).length === 1, "control: a direct read by URL is flagged");
ok(directReads(`const s = fs.readFileSync(join(ROOT, "src", "server.js"), "utf8");`).length === 1, "control: a direct read by joined path is flagged");
ok(directReads(`const s = await readFile("src/server.js", "utf8");`).length === 1, "control: an fs/promises read is flagged");
ok(directReads(`const s = read("src/server.js", "utf8");`).length === 1, "control: a read through a local alias is flagged");
ok(directReads(`const srv = rf(new URL("../src/server.js", import.meta.url), "utf8");`).length === 1, "control: a read through any alias that names an encoding is flagged");
ok(directReads(`spawn(process.execPath, [fileURLToPath(new URL("../src/server.js", import.meta.url))]);`).length === 0, "control: booting the server is not a read");
ok(directReads(`const P = join(ROOT, "src/x402-index.js");\nconst s = readFileSync(P, "utf8");`).length === 1, "control: a read through a named path is flagged");
ok(directReads("const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), \"utf8\");\nok(/x/.test(src(\"server.js\")));").length === 1, "control: a read through a src/ helper handed the file name is flagged");
ok(directReads("const src = (f) => readFileSync(join(ROOT, \"src\", f), \"utf8\");\nconst idx = src(\"x402-index.js\");").length === 1, "control: a joined-path helper handed the index is flagged");
ok(directReads("const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), \"utf8\");\nconst p = src(\"pages.js\");").length === 0, "control: the same helper on another file is not flagged");
ok(directReads("const src = (f) => pathToFileURL(join(ROOT, \"src\", f)).href;\nconst index = await import(src(\"x402-index.js\"));").length === 0, "control: a helper that names a module to import is not a read");
ok(directReads(`ok(/x/.test(readFileSync("src/server.js", "utf8")));`).length === 1, "control: a read nested in another call's arguments is flagged");
ok(directReads(`const s = serverSource();\nconst j = readFileSync(join(ROOT, "mcp", "server.json"), "utf8");`).length === 0, "control: the helper and another server file are not flagged");

const files = [];
const walk = (d) => {
  for (const f of readdirSync(d)) {
    if (f === "node_modules" || f.startsWith(".")) continue;
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p); else if (/\.(?:m?js|cjs)$/.test(f)) files.push(p);
  }
};
walk(join(REPO_ROOT, "scripts"));
const offenders = [];
for (const f of files) {
  const rel = relative(REPO_ROOT, f);
  if (DIRECT_READERS.has(rel)) continue;
  for (const [n, l] of directReads(readFileSync(f, "utf8"))) offenders.push(`${rel}:${n}: ${l.slice(0, 160)}`);
}
for (const o of offenders) console.error(`  direct read: ${o}`);
ok(offenders.length === 0, `no script reads src/server.js or src/x402-index.js directly; ${offenders.length} found (read it with serverSource() or indexSource() from scripts/lib/server-source.js)`);
for (const rel of DIRECT_READERS.keys()) ok(existsSync(join(REPO_ROOT, rel)), `the listed direct reader ${rel} exists`);

// The inliner on a fixture tree.
const tree = mkdtempSync(join(tmpdir(), "server-source-"));
try {
  mkdirSync(join(tree, "src", "server"), { recursive: true });
  writeFileSync(join(tree, "src", "server.js"), ["const a = 1;", "// @inline src/server/m.js", "registerM(app, ctx);", "const z = 26;"].join("\n"));
  writeFileSync(join(tree, "src", "server", "m.js"), ["export function registerM(app, ctx) {", "const { a } = ctx;", "// @inline-begin", "const b = 2;", "app.get(\"/b\", (req, res) => res.json({ b }));", "// @inline-end", "}"].join("\n"));
  ok(serverSource(tree) === ["const a = 1;", "const b = 2;", "app.get(\"/b\", (req, res) => res.json({ b }));", "registerM(app, ctx);", "const z = 26;"].join("\n"),
    "a marker line is replaced by the module's lines between its marks, and the call line stays");
  writeFileSync(join(tree, "src", "server", "m.js"), "export function registerM() {}\n");
  let threw = false;
  try { serverSource(tree); } catch { threw = true; }
  ok(threw, "a module without its marks is refused, not read as empty");
} finally { rmSync(tree, { recursive: true, force: true }); }

// The real tree.
const mods = inlinedModules();
const dir = join(REPO_ROOT, "src", "server");
const onDisk = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => `src/server/${f}`) : [];
ok(new Set(mods).size === mods.length, `each inlined module has one marker in src/server.js (${mods.length})`);
ok(onDisk.every((m) => mods.includes(m)) && mods.every((m) => onDisk.includes(m)), `every src/server/ module is inlined and every marker names one (${onDisk.join(", ") || "none yet"})`);
// A moved module has no import-time effect: imports and comments, then one
// exported factory whose body ends the file. Its moved lines run only when
// server.js calls the factory, at the line the code held.
/** Why a module's text is not that shape, or "" when it is. */
export function moduleShapeProblem(text) {
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && (/^\s*(?:\/\/.*)?$/.test(lines[i]) || /^import [^;]*;$/.test(lines[i]))) i++;
  if (!/^export function \w+\((?:ctx|app, ctx)\) \{$/.test(lines[i] || "")) return `line ${i + 1} is not the exported factory: ${String(lines[i]).slice(0, 80)}`;
  const rest = lines.slice(i + 1);
  if (rest.some((l) => /^export\b/.test(l))) return "a second top-level export";
  let end = lines.length - 1;
  while (end > i && !lines[end].trim()) end--;
  if (lines[end] !== "}") return "the factory's closing brace does not end the file";
  // A dynamic import resolves from this file's directory, one below src/: a
  // sibling of server.js is "../x.js" here, and "./x.js" names nothing.
  const local = lines.findIndex((l) => /\bimport\(\s*["'`]\.\/(?!server\/)/.test(l));
  if (local >= 0) return `line ${local + 1} imports "./" from src/server/, where src/ modules are "../": ${lines[local].trim().slice(0, 80)}`;
  return "";
}
ok(moduleShapeProblem("// c\nimport { a } from \"../a.js\";\n\nexport function createX(ctx) {\nconst y = 1;\n}\n") === "", "control: an import-and-factory module reads as the shape");
ok(moduleShapeProblem("import { a } from \"../a.js\";\nsetInterval(a, 1000);\nexport function createX(ctx) {\n}\n") !== "", "control: a statement before the factory is refused");
ok(moduleShapeProblem("export function createX(ctx) {\n}\nconst cache = new Map();\n") !== "", "control: a statement after the factory is refused");
ok(moduleShapeProblem("export function createX(ctx) {\napp.post(\"/x\", async () => { await import(\"./refund-ledger.js\"); });\n}\n") !== "", "control: a moved dynamic import still spelled from src/ is refused");
for (const m of onDisk) {
  const why = moduleShapeProblem(readFileSync(join(REPO_ROOT, m), "utf8"));
  ok(!why, `${m} has no import-time effect (imports, then one exported factory)${why ? `: ${why}` : ""}`);
}

// A name a module takes from server.js after its call (bindLate) is checked
// at bind time: a removed or renamed one throws at boot instead of binding
// undefined for a best-effort reader to swallow. Every bindLate goes through
// checkLateBindings, with a spec naming exactly the names server.js hands it.
{
  const { checkLateBindings } = await import("../src/bind-late.js");
  const throws = (fn) => { try { fn(); return ""; } catch (e) { return e.message; } };
  ok(throws(() => checkLateBindings("m", { f: "function", o: ["get"] }, { f: () => 1, o: { get() {} } })) === "", "control: the declared kinds bind");
  ok(/f is undefined/.test(throws(() => checkLateBindings("m", { f: "function" }, {}))), "a missing function throws, naming it");
  ok(/o\.get is not a function/.test(throws(() => checkLateBindings("m", { o: ["get"] }, { o: {} }))), "an object without its method throws");
  ok(/o is null/.test(throws(() => checkLateBindings("m", { o: ["get"] }, { o: null }))), "a null object throws");
  ok(/x is not a name m takes/.test(throws(() => checkLateBindings("m", {}, { x: 1 }))), "an extra name throws");
  for (const m of onDisk) {
    const text = readFileSync(join(REPO_ROOT, m), "utf8");
    const binds = text.match(/\bbindLate\(late\) \{[^\n]*/g) || [];
    for (const b of binds) {
      const taken = /\(\{ ([\w$, ]+) \} = /.exec(b)?.[1].split(/,\s*/).sort().join(",");
      const checked = /checkLateBindings\("\w+", \{ ([^}]*\]?[^}]*) \}, late\)/.exec(b);
      const specNames = checked ? [...checked[1].matchAll(/(\w+): /g)].map((x) => x[1]).sort().join(",") : null;
      ok(!!checked && specNames === taken, `${m}: bindLate checks each name it takes (${taken} vs ${specNames})`);
    }
  }
  const raw = readFileSync(join(REPO_ROOT, "src", "server.js"), "utf8");
  const takers = onDisk.filter((m) => /\bbindLate\(late\) \{/.test(readFileSync(join(REPO_ROOT, m), "utf8"))).length;
  ok(takers === (raw.match(/^\w+\.bindLate\(\{ [\w$, ]+ \}\);$/gm) || []).length, `every module that takes late names is handed them by one bindLate call in server.js (${takers})`);
  for (const call of raw.match(/^\w+\.bindLate\(\{ [\w$, ]+ \}\);$/gm) || []) {
    ok(onDisk.some((m) => /checkLateBindings\(/.test(readFileSync(join(REPO_ROOT, m), "utf8"))), `server.js ${call} reaches a checked bindLate`);
  }
}

const srv = serverSource();
ok(!/^[ \t]*\/\/ @inline(?:-begin|-end)?\b/m.test(srv), "the inlined server source holds no marker or mark");
ok(srv.includes("const app = express();") && srv.length >= readFileSync(join(REPO_ROOT, "src", "server.js"), "utf8").length, "serverSource() reads the real src/server.js");
ok(indexSource() === inlinedSource("src/x402-index.js") && indexSource().length > 0, "indexSource() reads the real src/x402-index.js");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
