// The tree of main this one is compared with, for the suites that hold a
// promise "against main" (scripts/test-bazaar-listing-parity.js,
// scripts/test-protected-tools.js): which commit, and a checkout of it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return ""; } };
const execOk = (...a) => { try { execFileSync("git", a, { cwd: ROOT, stdio: "ignore" }); return true; } catch { return false; } };

/** The commit this tree is held to: `override` (any commit-ish), else the
 *  merge base with origin/main or main, else HEAD's first parent when HEAD is
 *  already on main; null when none is readable. */
export function baseRef(override = "") {
  if (override) return git("rev-parse", override);
  const head = git("rev-parse", "HEAD");
  for (const main of ["origin/main", "main"]) {
    const m = tryGit("rev-parse", "--verify", "--quiet", main);
    if (!m) continue;
    // HEAD already on main (a push to main): compare with the commit before it.
    if (execOk("merge-base", "--is-ancestor", head, m)) return tryGit("rev-parse", "HEAD^1") || null;
    return tryGit("merge-base", head, m) || null;
  }
  return null;
}

/** Run `fn(dir)` on a checkout of `ref` that can import its own modules. */
export async function withBaseTree(ref, label, fn) {
  const baseDir = mkdtempSync(join(tmpdir(), `a402-${label}-`));
  try {
    execFileSync("sh", ["-c", 'git archive "$1" | tar -x -C "$2"', "sh", ref, baseDir], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
    // The base runs on its own dependencies: the head's node_modules only when
    // both lockfiles are the same, else a clean install of the base lockfile
    // (a dependency move can drop an export the base imports, so the head's
    // packages would not load the base at all).
    const sameLock = existsSync(join(baseDir, "package-lock.json")) && readFileSync(join(baseDir, "package-lock.json"), "utf8") === readFileSync(join(ROOT, "package-lock.json"), "utf8");
    if (sameLock && existsSync(join(ROOT, "node_modules"))) symlinkSync(join(ROOT, "node_modules"), join(baseDir, "node_modules"), "dir");
    else {
      console.log("base lockfile differs from the head's: installing the base's dependencies");
      execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: baseDir, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, UPSTREAM_COSTS_JSON: "", PROTECTED_TOOLS_JSON: "", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" } });
    }
    console.log(`base ${ref.slice(0, 9)}; head ${git("rev-parse", "--short", "HEAD")} (working tree)`);
    return await fn(baseDir);
  } finally { rmSync(baseDir, { recursive: true, force: true }); }
}
