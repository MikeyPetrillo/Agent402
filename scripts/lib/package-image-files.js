// The files a published package's server needs at run time, and whether each
// image (a Dockerfile that copies from the package's folder) and the npm
// "files" list carry them. Shared by scripts/test-mcp-dockerfiles.js and
// scripts/test-staged-writes.js, so a module added to a package (the staged
// write helper, or any other) fails both guards when an image misses it.
//
// The graph starts at every entry the package declares (main, bin, exports)
// and follows each local reference a module makes:
//   - every import form: `import x from`, `export ... from`, a bare
//     `import "./x.js"`, a dynamic `import("./x.js")` and `require`;
//   - a file read or a worker named from the module's own URL:
//     `new URL("./x", import.meta.url)`;
//   - a path joined onto the module's own folder:
//     `join(HERE, "x")` or `resolve(HERE, "x")`, where HERE is
//     `dirname(fileURLToPath(import.meta.url))`.
// A local reference outside the package folder, or to a file that does not
// exist, is returned as unresolved: neither an image nor the package could
// carry it.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, normalize, relative } from "node:path";

const LOCAL_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;
const OWN_URL = /\bnew\s+URL\s*\(\s*["'](\.{0,2}\/?[^"':]+)["']\s*,\s*import\.meta\.url\s*\)/g;
const HERE_DECL = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:path\.)?dirname\s*\(\s*(?:url\.)?fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\)/g;
const SOURCE = /\.(?:m|c)?js$/;

/** Every local reference in one module's text, as written (relative to it). */
export function localReferencesOf(src) {
  const out = [...src.matchAll(LOCAL_IMPORT)].map((m) => m[1]);
  for (const m of src.matchAll(OWN_URL)) out.push(m[1].startsWith(".") ? m[1] : `./${m[1]}`);
  for (const [, here] of src.matchAll(HERE_DECL)) {
    const joined = new RegExp(`\\b(?:path\\.)?(?:join|resolve)\\s*\\(\\s*${here.replace(/\$/g, "\\$")}\\s*,\\s*["']([^"']+)["']\\s*\\)`, "g");
    for (const m of src.matchAll(joined)) out.push(m[1].startsWith(".") ? m[1] : `./${m[1]}`);
  }
  return out;
}

/** The entry files a package manifest declares, relative to its folder. */
export function packageEntries(pkg) {
  const out = new Set();
  const add = (v) => { if (typeof v === "string" && !v.includes(":") && !v.startsWith("/")) out.add(normalize(v).split("\\").join("/")); };
  add(pkg.main);
  if (typeof pkg.bin === "string") add(pkg.bin); else for (const v of Object.values(pkg.bin || {})) add(v);
  const walk = (e) => { if (typeof e === "string") { if (!e.endsWith(".d.ts")) add(e); } else if (e && typeof e === "object") for (const v of Object.values(e)) walk(v); };
  walk(pkg.exports);
  return [...out];
}

/** { need: Set of files relative to the package folder, unresolved: [] }. */
export function packageGraph(root, pkgDir) {
  const base = join(root, pkgDir);
  const pkg = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
  const need = new Set();
  const unresolved = [];
  const visit = (rel) => {
    rel = normalize(rel).split("\\").join("/");
    if (need.has(rel)) return;
    if (rel.startsWith("..") || !existsSync(join(base, rel)) || statSync(join(base, rel)).isDirectory()) { unresolved.push(rel); return; }
    need.add(rel);
    if (!SOURCE.test(rel)) return;
    const src = readFileSync(join(base, rel), "utf8");
    for (const spec of localReferencesOf(src)) visit(join(dirname(rel), spec));
  };
  visit("package.json");
  for (const entry of packageEntries(pkg)) visit(entry);
  return { need, unresolved, entries: packageEntries(pkg), pkg };
}

/** The package-relative paths one Dockerfile copies from `pkgDir/`, and whether
 *  it copies the whole folder. A copy from another build stage is not read. */
export function dockerfileCopies(text, pkgDir) {
  const copied = new Set();
  let whole = false;
  const lines = text.replace(/\\\r?\n/g, " ").split("\n");
  for (const line of lines) {
    const m = /^\s*(?:COPY|ADD)\s+(.*)$/i.exec(line);
    if (!m) continue;
    let args = m[1].trim();
    let toks;
    if (args.replace(/^(?:--\S+\s+)*/, "").startsWith("[")) {
      try { toks = JSON.parse(args.replace(/^(?:--\S+\s+)*/, "")); } catch { toks = []; }
    } else toks = args.split(/\s+/);
    if (toks.some((t) => /^--from=/.test(t))) continue;
    toks = toks.filter((t) => !t.startsWith("--"));
    for (const tok of toks.slice(0, -1)) {
      const t = tok.replace(/^\.\//, "");
      if (t === pkgDir || t === `${pkgDir}/` || t === `${pkgDir}/.`) whole = true;
      else if (t.startsWith(`${pkgDir}/`)) copied.add(t.slice(pkgDir.length + 1));
    }
  }
  return { copied, whole };
}

/** The tracked Dockerfiles under root (node_modules and dot folders skipped). */
export function dockerfilesUnder(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/^Dockerfile(?:\..+)?$|\.Dockerfile$/.test(name)) out.push(relative(root, p).split("\\").join("/"));
    }
  };
  walk(root);
  return out.sort();
}

/** The images of a package (a Dockerfile that copies its whole folder or one
 *  of its entry files; an image that copies only its manifest, as the server
 *  image does for a version, is not one) and the needed files each misses. */
export function imageGaps(root, pkgDir, need, entries, dockerfiles = dockerfilesUnder(root), readText = (df) => readFileSync(join(root, df), "utf8")) {
  const out = [];
  for (const df of dockerfiles) {
    const { copied, whole } = dockerfileCopies(readText(df), pkgDir);
    if (!whole && !entries.some((e) => copied.has(e))) continue;
    out.push({ dockerfile: df, missing: whole ? [] : [...need].filter((f) => !copied.has(f)) });
  }
  return out;
}

/** The needed files a package's npm "files" list does not ship (npm always
 *  ships package.json, the README and the license). */
export function notShipped(pkg, need) {
  const files = pkg.files || [];
  const always = (f) => f === "package.json" || /^(?:README|LICENSE|LICENCE)(?:\.[^/]*)?$/i.test(f);
  return [...need].filter((f) => !always(f) && !files.some((e) => e === f || (e.endsWith("/") ? f.startsWith(e) : f.startsWith(`${e}/`))));
}
