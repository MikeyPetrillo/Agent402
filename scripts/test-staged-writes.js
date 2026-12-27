// The published packages stage files in folders other local users may be able
// to write to (a config folder, a state folder), so every staged write goes
// through one helper that creates a random temp name exclusively and never
// through a symbolic link (mcp/staged-write.js; openclaw/staged-write.js is the
// same file, since neither package depends on the other).
//
// This guard reads the package trees (mcp, client, tollbooth, adapters,
// openclaw; their tests excluded) and fails on:
//   1. a temp path built from the process id (`${file}.${process.pid}.tmp`):
//      predictable, so a link can be planted at it;
//   2. a writeFileSync or copyFileSync followed within a few lines by a
//      renameSync outside the helper: a stage that opens by path with no
//      O_EXCL | O_NOFOLLOW;
//   3. an append or a mode change by path (appendFileSync, chmodSync, an
//      openSync with an "a" flag): it follows a link planted at the name;
//      append through appendOwnFile and set a mode through the descriptor;
//   4. the two copies of the helper differing;
//   5. in the files mcp and openclaw ship (the packages that keep files in a
//      folder another local user may reach), a read by path (readFileSync, readFile,
//      createReadStream) outside the helper: it waits on a FIFO planted at
//      the name and reads any length. Read through readOwnFile or
//      readPlainFile. A read of the package's own package.json, of standard
//      input (0) or of /proc is not a finding.
//   6. an image of mcp/ or openclaw/ (any Dockerfile that copies the server)
//      or the npm "files" list missing a file the server reads.
// Controls: each pattern is matched on a sample of the old code, and the
// helper's own code and an exclusive openSync stage are not.
//
//   node scripts/test-staged-writes.js
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { packageGraph, imageGaps, notShipped, dockerfileCopies } from "./lib/package-image-files.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const TREES = ["mcp", "client", "tollbooth", "adapters", "openclaw"];
const HELPERS = new Set(["mcp/staged-write.js", "openclaw/staged-write.js"]);
const SOURCE = /\.(?:m|c)?[jt]s$/;
const TEST_FILE = /(?:^|\/)(?:test[^/]*|[^/]*\.test\.[^/]+|[^/]*\.spec\.[^/]+)$|(?:^|\/)(?:test|tests|__tests__|fixtures)\//;

let pass = 0, failures = 0;
const ok = (c, m) => { if (c) pass++; else { failures++; console.error(`FAIL: ${m}`); } };

const PID_TMP = /\$\{[^}]*\}\.\$\{\s*process\.pid\s*\}[^`]*\.tmp/;
const WINDOW = 6;
// A read by path, and the reads that are not of a path another user can plant.
const READ_BY_PATH = /(?<![\w.])(?:fs\.)?(?:readFileSync|readFile|createReadStream)\s*\(/;
const READ_ALLOWED = /(?:readFileSync|readFile)\s*\(\s*(?:0\s*[,)]|new URL\(\s*["'`]\.\/package\.json["'`]|new URL\(rel, from\)|join\(\s*HERE\s*,\s*["'`]package\.json["'`]\)|`\/proc\/|fd\s*,)/;
/** Rule 5's findings in one file's text: [{ line, rule }]. */
export function readFindingsOf(text) {
  const out = [];
  text.split("\n").forEach((l, i) => {
    if (READ_BY_PATH.test(l) && !READ_ALLOWED.test(l)) out.push({ line: i + 1, rule: "a read by path, which waits on a FIFO planted at the name; read through readOwnFile or readPlainFile" });
  });
  return out;
}
/** The findings in one file's text: [{ line, rule }]. */
export function findingsOf(text) {
  const out = [];
  const lines = text.split("\n");
  lines.forEach((l, i) => {
    if (PID_TMP.test(l)) out.push({ line: i + 1, rule: "a temp path built from process.pid" });
    if (/(?<![\w.])(?:fs\.)?(?:appendFileSync|chmodSync|lchmodSync)\s*\(/.test(l) || /\bopenSync\s*\([^,()]+,\s*["'`]a\+?["'`]/.test(l)) out.push({ line: i + 1, rule: "an append or a mode change by path, which follows a link planted at the name" });
    if (/\b(?:writeFileSync|copyFileSync)\s*\(/.test(l)) {
      const ahead = lines.slice(i, i + WINDOW).join("\n");
      if (/\brenameSync\s*\(/.test(ahead)) out.push({ line: i + 1, rule: "a writeFileSync or copyFileSync staged and renamed outside the helper" });
    }
  });
  return out;
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (SOURCE.test(name)) yield p;
  }
}

// Controls: the old writers' code is caught; the helper and an exclusive stage are not.
ok(findingsOf("      const tmp = `${file}.${process.pid}.tmp`;\n      writeFileSync(tmp, out, { mode: 0o600 });\n      renameSync(tmp, file);").length === 2, "control: the old staging code is caught on both rules");
ok(findingsOf("  const tmp = `${dest}.${randomBytes(6).toString(\"hex\")}.tmp`;\n  copyFileSync(path, tmp);\n  chmodSync(tmp, 0o600);\n  renameSync(tmp, dest);").length === 2, "control: a copyFileSync staged by path, and its chmod by path, are caught");
ok(findingsOf(readFileSync(join(ROOT, "mcp/staged-write.js"), "utf8")).length === 0, "control: the helper's own code is not a finding");
ok(findingsOf("  try { fd = openSync(tmp, createFlags, 0o600); } catch (e) { throw linkRefusal(e); }\n  try { writeAll(fd); } finally { closeSync(fd); }\n  renameSync(tmp, path);").length === 0, "control: an exclusive openSync stage is not a finding");
ok(findingsOf("writeFileSync(file, pk + \"\\n\", { mode: 0o600, flag: \"wx\" });").length === 0, "control: a create-only write with no rename is not a finding");
// The receipt log's old append (open "a", chmod and append by path) is caught
// on each of its three lines; a descriptor's fchmodSync and appendOwnFile are not.
ok(findingsOf("  closeSync(openSync(file, \"a\", 0o600));\n  if (process.platform !== \"win32\") { try { chmodSync(file, 0o600); } catch { /* owner set it */ } }\n  appendFileSync(file, JSON.stringify(line) + \"\\n\", { mode: 0o600 });").length === 3, "control: an append, a chmod and an open \"a\" by path are caught");
ok(findingsOf("    if (process.platform !== \"win32\") fchmodSync(fd, mode);\n    appendOwnFile(file, JSON.stringify(line) + \"\\n\", { mode: 0o600 });\n  const fd = openSync(lock, \"wx\", 0o600);").length === 0, "control: fchmodSync, appendOwnFile and an exclusive open are not findings");

// Rule 5's controls: the lock read that hung on a FIFO is caught; the helper's
// reads, a package.json, standard input and /proc are not.
ok(readFindingsOf("    const j = JSON.parse(readFileSync(path, \"utf8\"));").length === 1, "control: a lock read by path (the read a FIFO held) is caught");
ok(readFindingsOf("        try { existing = JSON.parse(readFileSync(cfgPath, \"utf8\")); }").length === 1, "control: a config read by path is caught");
ok(readFindingsOf("const VERSION = JSON.parse(readFileSync(new URL(\"./package.json\", import.meta.url), \"utf8\")).version;\n    if (key === \"-\") key = readFileSync(0, \"utf8\").trim();\n      const stat = readFileSync(`/proc/${pid}/stat`, \"utf8\");\n    if (maxBytes == null) return readFileSync(fd, \"utf8\");\n  try { existing = JSON.parse(readPlainFile(cfgPath, { encoding: \"utf8\" })); }").length === 0, "control: package.json, standard input, /proc, a descriptor and readPlainFile are not findings");
// The files a package ships (its package.json `files`, a folder entry covering what is under it).
const SHIPS = Object.fromEntries(["mcp", "openclaw"].map((pkg) => [pkg, (JSON.parse(readFileSync(join(ROOT, pkg, "package.json"), "utf8")).files || []).map((f) => f.replace(/\/+$/, ""))]));
const shipped = (tree, rel) => Object.hasOwn(SHIPS, tree) && SHIPS[tree].some((f) => rel === `${tree}/${f}` || rel.startsWith(`${tree}/${f}/`));
let readScanned = 0;
let scanned = 0;
for (const tree of TREES) {
  let st;
  try { st = statSync(join(ROOT, tree)); } catch { continue; }
  if (!st.isDirectory()) continue;
  for (const p of walk(join(ROOT, tree))) {
    const rel = relative(ROOT, p).split("\\").join("/");
    if (TEST_FILE.test(rel)) continue;
    // The helper is read for rule 5 too (its own reads are of a descriptor or /proc).
    if (HELPERS.has(rel)) { readScanned++; for (const f of readFindingsOf(readFileSync(p, "utf8"))) ok(false, `${rel}:${f.line}: ${f.rule}`); continue; }
    scanned++;
    for (const f of findingsOf(readFileSync(p, "utf8"))) ok(false, `${rel}:${f.line}: ${f.rule}; stage through ./staged-write.js (writeFileStaged)`);
    if (shipped(tree, rel)) { readScanned++; for (const f of readFindingsOf(readFileSync(p, "utf8"))) ok(false, `${rel}:${f.line}: ${f.rule} (./staged-write.js)`); }
  }
}
ok(scanned > 50, `the package trees were read (${scanned} files)`);
ok(readScanned > 20 && shipped("mcp", "mcp/staged-write.js") && !shipped("mcp", "mcp/build-bundle.js"), `the shipped files of mcp and openclaw were read for reads by path (${readScanned} files; the bundle builder, not shipped, is not one)`);
ok(readFileSync(join(ROOT, "mcp/staged-write.js"), "utf8") === readFileSync(join(ROOT, "openclaw/staged-write.js"), "utf8"), "mcp/staged-write.js and openclaw/staged-write.js are the same file");
for (const pkg of ["mcp", "openclaw"]) {
  const files = JSON.parse(readFileSync(join(ROOT, pkg, "package.json"), "utf8")).files || [];
  ok(files.includes("staged-write.js"), `${pkg}/package.json ships staged-write.js`);
}
// 6. A module routed through the helper ships with it: every image of a
// package (a Dockerfile that copies its server; scripts/lib/package-image-files.js)
// copies the helper and every other file the server reads, and the npm
// "files" list ships them, so moving a writer onto the helper cannot leave an
// image that builds and then fails to start (scripts/test-mcp-dockerfiles.js
// reads the same graph).
for (const pkg of ["mcp", "openclaw"]) {
  const { need, unresolved, entries, pkg: manifest } = packageGraph(ROOT, pkg);
  ok(need.has("staged-write.js"), `${pkg}: the server reads staged-write.js`);
  ok(unresolved.length === 0, `${pkg}: every local reference resolves inside the package (${unresolved.join(", ") || "none unresolved"})`);
  for (const { dockerfile, missing } of imageGaps(ROOT, pkg, need, entries)) ok(missing.length === 0, `${dockerfile} copies every file the ${pkg} server reads${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
  const gaps = notShipped(manifest, need);
  ok(gaps.length === 0, `${pkg}/package.json ships every file the server reads${gaps.length ? ` (missing: ${gaps.join(", ")})` : ""}`);
}
{
  // Control: an image one file short is reported, and the full list is not.
  const { need, entries } = packageGraph(ROOT, "mcp");
  const full = readFileSync(join(ROOT, "mcp/Dockerfile"), "utf8");
  const short = full.replace(/ mcp\/staged-write\.js/, "");
  const gap = (text) => imageGaps(ROOT, "mcp", need, entries, ["image"], () => text)[0]?.missing;
  ok(short !== full && gap(short)?.join(",") === "staged-write.js" && gap(full)?.length === 0 && dockerfileCopies(short, "mcp").copied.has("index.js"), "control: mcp/Dockerfile without staged-write.js is caught by name; the full list is not");
}

if (failures) { console.error(`staged writes: ${failures} failed, ${pass} passed`); process.exit(1); }
console.log(`staged writes: ${pass} checks passed (${scanned} package files read)`);
