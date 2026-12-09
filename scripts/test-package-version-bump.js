#!/usr/bin/env node
// A published package whose shipped files changed carries a new version.
//
// npm shows a package only as it was published: a README edit, or any edit to
// a file the package ships, reaches nobody until the version moves. The publish
// gate's scripts/test-package-audit.js catches a README that differs from the
// published tarball, but it runs only on main, after a merge. This check runs
// on every push and needs no registry: for each package the deploy.yml publish
// job ships (scripts/lib/published-packages.js), it diffs the tree against the
// base and fails when a shipped file changed while package.json's version did
// not move up (a lower or equal version, or one that cannot be read, fails).
//
// Shipped files are what npm packs: the `files` list (a path, a directory, or a
// glob; a "!" entry excludes), package.json, README*, LICENSE* and LICENCE*,
// the `main` file and every `bin` file. In package.json only what a buyer reads
// counts: `scripts` and `devDependencies` may change without a release. A
// package with no package.json at the base is new and is not held. A version
// that was bumped and not yet published may be bumped again; a skipped number
// is harmless.
//
// The Python packages (every tracked pyproject.toml, published to PyPI by their
// own workflows) are held the same way: PyPI shows a release's README as it was
// uploaded, so a shipped file changed with the same version fails. Shipped is
// pyproject.toml, its `readme` file, README*, LICENSE* and LICENCE*, and every
// directory the wheel's `packages` list names (the whole directory when no list
// is written). The version is [project].version, or the `__version__` in the
// file [tool.hatch.version].path names.
//
// The base is PACKAGE_BUMP_BASE (any commit-ish), else the merge base with
// origin/main, else HEAD's first parent when HEAD is already on main. It needs
// git history (the lane checks out with fetch-depth 0); under CI a base that
// cannot be read fails.
//
//   node scripts/test-package-version-bump.js
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { publishedPackageDirs } from "./lib/published-packages.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const git = (cwd, ...a) => execFileSync("git", ["-c", "core.quotepath=off", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (cwd, ...a) => { try { return git(cwd, ...a); } catch { return ""; } };
const gitOk = (cwd, ...a) => { try { execFileSync("git", a, { cwd, stdio: "ignore" }); return true; } catch { return false; } };

/** The commit this tree's packages are held to. */
export function baseRef(cwd = ROOT, env = process.env) {
  if (env.PACKAGE_BUMP_BASE) return git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${env.PACKAGE_BUMP_BASE}^{commit}`);
  const head = git(cwd, "rev-parse", "HEAD");
  for (const main of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const m = tryGit(cwd, "rev-parse", "--verify", "--quiet", main);
    if (!m) continue;
    // HEAD already on main (a push to main): compare with the commit before it.
    if (gitOk(cwd, "merge-base", "--is-ancestor", head, m)) return tryGit(cwd, "rev-parse", "HEAD^1") || null;
    return tryGit(cwd, "merge-base", head, m) || null;
  }
  return null;
}

function globRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}(/.*)?$`);
}

/** Whether npm packs `rel` (a path inside the package) for this package.json. */
export function isShipped(rel, pkg) {
  const r = String(rel).replace(/^\.\//, "");
  if (r === "package.json") return true;
  if (!r.includes("/") && /^(README|LICENSE|LICENCE)(\.[^/]*)?$/i.test(r)) return true;
  const strip = (p) => String(p).replace(/^\.\//, "").replace(/\/+$/, "");
  if (pkg.main && strip(pkg.main) === r) return true;
  const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin || {});
  if (bins.some((b) => strip(b) === r)) return true;
  if (!Array.isArray(pkg.files)) return true; // no allowlist: npm packs the directory
  let shipped = false;
  for (const raw of pkg.files) {
    const neg = String(raw).startsWith("!");
    const entry = strip(neg ? String(raw).slice(1) : raw);
    if (!entry) continue;
    if (globRegex(entry).test(r)) shipped = !neg;
  }
  return shipped;
}

/** Whether semver `a` is above `b` (major.minor.patch; a prerelease sorts below its release). */
export function versionAbove(a, b) {
  const parse = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+.*)?$/.exec(String(v || "")); return m ? [+m[1], +m[2], +m[3], m[4] || ""] : null; };
  const x = parse(a), y = parse(b);
  if (!x || !y) return false; // unreadable: held as not bumped
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  if (x[3] === y[3]) return false;
  if (!x[3]) return true; if (!y[3]) return false;
  return x[3] > y[3];
}

/** package.json as a buyer reads it: no version, scripts or devDependencies. */
function readable(pkg) {
  const { version, scripts, devDependencies, ...rest } = pkg || {};
  return JSON.stringify(rest);
}

/** Every package in `dirs` whose shipped files changed since `base` with the same version. */
export function unbumpedPackages({ cwd = ROOT, base, dirs }) {
  // A base that is not a commit would read every package as new and pass.
  if (!/^[0-9a-f]{40,64}$/.test(String(base)) || !gitOk(cwd, "cat-file", "-e", `${base}^{commit}`)) throw new Error(`the base ${JSON.stringify(base)} is not a commit`);
  const out = [];
  for (const dir of dirs) {
    // A plain relative path only: "./a", "a/", "a//b" or "a/../b" would match no diff path and pass.
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(String(dir)) || String(dir).split("/").some((seg) => seg === "." || seg === "..")) throw new Error(`the package directory ${JSON.stringify(dir)} is not a plain relative path`);
    const baseText = tryGit(cwd, "show", `${base}:${dir}/package.json`);
    if (!baseText) continue; // new package
    const basePkg = JSON.parse(baseText);
    const headPkg = JSON.parse(readFileSync(join(cwd, dir, "package.json"), "utf8"));
    if (versionAbove(headPkg.version, basePkg.version)) continue;
    const changed = git(cwd, "diff", "--name-only", "--no-renames", "-z", base, "--", dir).split("\0").filter(Boolean)
      .map((p) => p.slice(dir.length + 1))
      .filter((rel) => isShipped(rel, headPkg) || isShipped(rel, basePkg))
      .filter((rel) => rel !== "package.json" || readable(basePkg) !== readable(headPkg));
    if (changed.length) out.push({ dir, name: headPkg.name, version: headPkg.version, changed });
  }
  return out;
}

/** One TOML section's `key = "value"` and `key = ["a", "b"]` lines (the subset pyproject.toml uses here). */
function tomlSection(text, section) {
  const out = {};
  let cur = null;
  for (const line of String(text || "").split("\n")) {
    const h = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (h) { cur = h[1].trim(); continue; }
    if (cur !== section) continue;
    const kv = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!kv) continue;
    const v = kv[2];
    if (/^"[^"]*"$/.test(v)) out[kv[1]] = v.slice(1, -1);
    else if (/^\[.*\]$/.test(v)) out[kv[1]] = [...v.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  }
  return out;
}

/** A Python package's name, version, readme and wheel package directories; `readRel` reads a file in its directory ("" when absent). */
export function pyPackage(pyprojectText, readRel) {
  const project = tomlSection(pyprojectText, "project");
  let version = typeof project.version === "string" ? project.version : "";
  const vpath = tomlSection(pyprojectText, "tool.hatch.version").path;
  if (!version && typeof vpath === "string") version = (/^__version__\s*=\s*["']([^"']+)["']/m.exec(readRel(vpath) || "") || [])[1] || "";
  const wheel = tomlSection(pyprojectText, "tool.hatch.build.targets.wheel").packages;
  return { name: project.name || "", version, readme: typeof project.readme === "string" ? project.readme : "", packages: Array.isArray(wheel) ? wheel : null };
}

/** Whether a Python package ships `rel` (a path inside its directory). */
export function isPyShipped(rel, py) {
  const r = String(rel).replace(/^\.\//, "");
  if (r === "pyproject.toml" || (py.readme && r === py.readme)) return true;
  if (!r.includes("/") && /^(README|LICENSE|LICENCE)(\.[^/]*)?$/i.test(r)) return true;
  if (!py.packages) return true; // no wheel list: the build takes the directory
  return py.packages.some((p) => { const d = String(p).replace(/^\.\//, "").replace(/\/+$/, ""); return d && (r === d || r.startsWith(`${d}/`)); });
}

/** Every tracked Python package directory (the directory of each pyproject.toml). */
export function pythonPackageDirs(cwd = ROOT) {
  return git(cwd, "ls-files", "-z", "--", "*pyproject.toml").split("\0").filter(Boolean)
    .filter((p) => p === "pyproject.toml" || p.endsWith("/pyproject.toml")).map((p) => p.slice(0, -"/pyproject.toml".length)).filter(Boolean).sort();
}

/** Every Python package in `dirs` whose shipped files changed since `base` with the same version. */
export function unbumpedPythonPackages({ cwd = ROOT, base, dirs }) {
  if (!/^[0-9a-f]{40,64}$/.test(String(base)) || !gitOk(cwd, "cat-file", "-e", `${base}^{commit}`)) throw new Error(`the base ${JSON.stringify(base)} is not a commit`);
  const out = [];
  for (const dir of dirs) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(String(dir)) || String(dir).split("/").some((seg) => seg === "." || seg === "..")) throw new Error(`the package directory ${JSON.stringify(dir)} is not a plain relative path`);
    const baseText = tryGit(cwd, "show", `${base}:${dir}/pyproject.toml`);
    if (!baseText) continue; // new package
    const basePy = pyPackage(baseText, (rel) => tryGit(cwd, "show", `${base}:${dir}/${rel}`));
    const headPy = pyPackage(readFileSync(join(cwd, dir, "pyproject.toml"), "utf8"), (rel) => { try { return readFileSync(join(cwd, dir, rel), "utf8"); } catch { return ""; } });
    if (versionAbove(headPy.version, basePy.version)) continue;
    const changed = git(cwd, "diff", "--name-only", "--no-renames", "-z", base, "--", dir).split("\0").filter(Boolean)
      .map((p) => p.slice(dir.length + 1))
      .filter((rel) => isPyShipped(rel, headPy) || isPyShipped(rel, basePy));
    if (changed.length) out.push({ dir, name: headPy.name, version: headPy.version || "(unreadable)", changed });
  }
  return out;
}

// Offline controls in a scratch repository, so a blind check cannot pass.
function controls() {
  const dir = mkdtempSync(join(tmpdir(), "pkg-bump-"));
  try {
    const g = (...a) => git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...a);
    g("init", "-q", "-b", "main");
    const pkgDir = join(dir, "adapters", "a");
    mkdirSync(join(pkgDir, "lib"), { recursive: true });
    const pkg = { name: "a", version: "1.0.0", main: "index.js", files: ["index.js", "lib/", "README.md"], scripts: { test: "node test.js" } };
    const writePkg = (p) => writeFileSync(join(pkgDir, "package.json"), JSON.stringify(p, null, 2) + "\n");
    writePkg(pkg);
    for (const f of ["index.js", "README.md", "test.js", "lib/x.js", "LICENSE", "notes.txt"]) writeFileSync(join(pkgDir, f), `${f} one\n`);
    g("add", "."); g("commit", "-q", "-m", "base");
    const base = g("rev-parse", "HEAD");
    const run = () => unbumpedPackages({ cwd: dir, base, dirs: ["adapters/a"] });
    const reset = () => { g("checkout", "-q", "--", "."); };

    ok(run().length === 0, "control: an unchanged package passes");
    writeFileSync(join(pkgDir, "README.md"), "README.md two\n");
    let r = run();
    ok(r.length === 1 && r[0].changed.join() === "README.md", `control: a README edit with the same version fails (${JSON.stringify(r)})`);
    writePkg({ ...pkg, version: "1.0.1" });
    ok(run().length === 0, "control: the same README edit with a patch bump passes");
    reset();
    writeFileSync(join(pkgDir, "lib", "x.js"), "changed\n");
    ok(run().length === 1, "control: a file under a listed directory fails unbumped");
    reset();
    writeFileSync(join(pkgDir, "LICENSE"), "changed\n");
    ok(run().length === 1, "control: LICENSE is always shipped");
    reset();
    for (const f of ["test.js", "notes.txt"]) writeFileSync(join(pkgDir, f), "changed\n");
    ok(run().length === 0, "control: a file the package does not ship passes unbumped");
    writePkg({ ...pkg, scripts: { test: "node test.js --x" }, devDependencies: { y: "1" } });
    ok(run().length === 0, "control: scripts and devDependencies may change unbumped");
    writePkg({ ...pkg, description: "new words" });
    ok(run().length === 1, "control: a package.json field a buyer reads fails unbumped");
    reset();
    // A committed change is read the same as a working-tree one.
    writeFileSync(join(pkgDir, "index.js"), "two\n");
    g("commit", "-q", "-am", "edit");
    ok(run().length === 1, "control: a committed edit to the main file fails unbumped");
    let threw = false; try { unbumpedPackages({ cwd: dir, base: "HEAD", dirs: ["adapters/a"] }); } catch { threw = true; }
    let threw2 = false; try { unbumpedPackages({ cwd: dir, base: "0".repeat(40), dirs: ["adapters/a"] }); } catch { threw2 = true; }
    ok(threw && threw2, "control: a base that is not a full commit id of this repository is refused, never read as every package new");
    let threw3 = false; try { baseRef(dir, { PACKAGE_BUMP_BASE: "--output=x" }); } catch { threw3 = true; }
    ok(threw3 && !existsSync(join(dir, "x")), "control: PACKAGE_BUMP_BASE is read as a revision, never a git option");
    writeFileSync(join(pkgDir, "README.md"), "README.md three\n");
    writePkg({ ...pkg, version: "0.9.9" });
    ok(run().length === 1, "control: a README edit with a lower version fails");
    reset();
    mkdirSync(join(pkgDir, "lib", "we\"ird"), { recursive: true });
    writeFileSync(join(pkgDir, "lib", "we\"ird", "t\tab.js"), "x\n");
    g("add", "adapters/a/lib");
    ok(run().length === 1, "control: a shipped file whose name git quotes is read");
    g("rm", "-q", "-r", "--cached", "adapters/a/lib/we\"ird"); rmSync(join(pkgDir, "lib", "we\"ird"), { recursive: true, force: true });
    ok(versionAbove("1.0.1", "1.0.0") && versionAbove("1.0.0", "1.0.0-rc.1") && !versionAbove("1.0.0", "1.0.0") && !versionAbove("0.9.9", "1.0.0") && !versionAbove("x", "1.0.0") && versionAbove("1.10.0", "1.9.9"), "control: versions compare as numbers");
    reset();
    g("mv", "adapters/a/lib/x.js", "adapters/a/notes2.txt");
    ok(run().length === 1, "control: a shipped file renamed to one the package does not ship fails unbumped");
    g("mv", "adapters/a/notes2.txt", "adapters/a/lib/x.js");
    const odd = ["./adapters/a", "adapters/a/", "adapters//a", "adapters/./a", "adapters/b/../a", "\"adapters/a\"", "-a"].filter((d) => { try { unbumpedPackages({ cwd: dir, base, dirs: [d] }); return true; } catch { return false; } });
    ok(odd.length === 0, `control: a package directory that is not a plain relative path is refused (${JSON.stringify(odd)})`);
    ok(isShipped("a/b.js", { files: ["**/*.js", "!a/b.js"] }) === false && isShipped("c/d.js", { files: ["**/*.js"] }) === true, "control: globs and exclusions are read");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

controls();

// The same controls for a Python package (pyproject.toml, a hatch version file).
function pyControls() {
  const dir = mkdtempSync(join(tmpdir(), "py-bump-"));
  try {
    const g = (...a) => git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...a);
    g("init", "-q", "-b", "main");
    const pkgDir = join(dir, "adapters", "p-py");
    mkdirSync(join(pkgDir, "p_mod"), { recursive: true });
    const pyproject = (extra = "") => `[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "p-example"\ndynamic = ["version"]\nreadme = "README.md"\ndependencies = ["requests>=2.25"]\n${extra}\n[tool.hatch.version]\npath = "p_mod/__init__.py"\n\n[tool.hatch.build.targets.wheel]\npackages = ["p_mod"]\n`;
    const setVersion = (v) => writeFileSync(join(pkgDir, "p_mod", "__init__.py"), `"""p"""\n__version__ = "${v}"\n`);
    writeFileSync(join(pkgDir, "pyproject.toml"), pyproject());
    setVersion("0.1.2");
    for (const f of ["README.md", "LICENSE", "test.py", "p_mod/core.py"]) writeFileSync(join(pkgDir, f), `${f} one\n`);
    g("add", "."); g("commit", "-q", "-m", "base");
    const base = g("rev-parse", "HEAD");
    const run = () => unbumpedPythonPackages({ cwd: dir, base, dirs: ["adapters/p-py"] });
    const reset = () => { g("checkout", "-q", "--", "."); };

    ok(pythonPackageDirs(dir).join() === "adapters/p-py", `py control: the package is found by its pyproject.toml (${pythonPackageDirs(dir).join()})`);
    const meta = pyPackage(readFileSync(join(pkgDir, "pyproject.toml"), "utf8"), (rel) => readFileSync(join(pkgDir, rel), "utf8"));
    ok(meta.name === "p-example" && meta.version === "0.1.2" && meta.packages.join() === "p_mod", `py control: name, the hatch version file and the wheel list are read (${JSON.stringify(meta)})`);
    ok(pyPackage('[project]\nname = "s"\nversion = "0.1.7"\n', () => "").version === "0.1.7", "py control: a static [project].version is read");
    ok(run().length === 0, "py control: an unchanged package passes");
    writeFileSync(join(pkgDir, "README.md"), "README.md two\n");
    let r = run();
    ok(r.length === 1 && r[0].changed.join() === "README.md", `py control: a README edit with the same version fails (${JSON.stringify(r)})`);
    setVersion("0.1.3");
    ok(run().length === 0, "py control: the same README edit with a patch bump passes");
    reset();
    writeFileSync(join(pkgDir, "p_mod", "core.py"), "changed\n");
    ok(run().length === 1, "py control: a file in a wheel package fails unbumped");
    reset();
    writeFileSync(join(pkgDir, "pyproject.toml"), pyproject('description = "new words"\n'));
    ok(run().length === 1, "py control: a pyproject.toml edit fails unbumped");
    reset();
    writeFileSync(join(pkgDir, "test.py"), "changed\n");
    ok(run().length === 0, "py control: a file the wheel does not ship passes unbumped");
    reset();
    writeFileSync(join(pkgDir, "README.md"), "README.md three\n");
    setVersion("0.1.1");
    ok(run().length === 1, "py control: a README edit with a lower version fails");
    setVersion("not a version");
    ok(run().length === 1, "py control: an unreadable version is held as not bumped");
    reset();
    let threw = false; try { unbumpedPythonPackages({ cwd: dir, base: "0".repeat(40), dirs: ["adapters/p-py"] }); } catch { threw = true; }
    ok(threw, "py control: a base that is not a commit of this repository is refused");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

pyControls();

const base = baseRef();
if (!base) {
  if (process.env.CI) ok(false, "a base commit could be read (origin/main, main or HEAD^1); the lane needs fetch-depth 0");
  else console.log("# no base commit (no origin/main, main or HEAD^1): the tree check is not run outside CI");
} else {
  const dirs = publishedPackageDirs();
  ok(dirs.length > 0, `the publish job lists packages (${dirs.length})`);
  for (const d of dirs) ok(existsSync(join(ROOT, d, "package.json")), `${d} has a package.json`);
  const bad = unbumpedPackages({ base, dirs });
  for (const b of bad) {
    ok(false, `${b.name}@${b.version} (${b.dir}): ${b.changed.join(", ")} changed since ${base.slice(0, 12)} with the same version; bump the patch version so npm shows it`);
  }
  if (!bad.length) ok(true, `every published package whose shipped files changed since ${base.slice(0, 12)} has a new version`);
  const pyDirs = pythonPackageDirs();
  ok(pyDirs.length >= 2 && pyDirs.includes("adapters/virtuals-game-py") && pyDirs.includes("adapters/langchain-py"), `the Python packages are found (${pyDirs.join(", ")})`);
  const pyBad = unbumpedPythonPackages({ base, dirs: pyDirs });
  for (const b of pyBad) {
    ok(false, `${b.name} ${b.version} (${b.dir}): ${b.changed.join(", ")} changed since ${base.slice(0, 12)} with the same version; bump the patch version so PyPI shows it`);
  }
  if (!pyBad.length) ok(true, `every Python package whose shipped files changed since ${base.slice(0, 12)} has a new version`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
