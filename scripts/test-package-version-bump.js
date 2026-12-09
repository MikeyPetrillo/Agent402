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
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
