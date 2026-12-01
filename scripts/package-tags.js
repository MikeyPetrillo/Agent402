// Tag each published npm package's current version in git, at the commit npm
// records it was published from. Run by the github-release job of deploy.yml
// after a deploy from main; GH_TOKEN carries contents: write for that job only.
//
// For every package the publish job ships (the directories its "Publish ...
// to npm" steps enter), with <name> and <version> from its package.json:
//   tag <name>@<version> present          -> nothing to do
//   the registry does not hold <version>  -> nothing to tag yet
//   the registry names no gitHead         -> not tagged (no commit to point at)
//   the commit is not in this repository  -> not tagged
//   otherwise                             -> create refs/tags/<name>@<version> at gitHead
// The tag points at the commit the package was built from, never at the
// commit this job happens to run on, so a version published earlier is tagged
// where it was published.
//
// A read that fails (the registry, the API) is a warning and the run goes on:
// a tag missed today is made by the next run. Only a malformed input fails.
// Imports nothing outside node: the job installs no packages. The gh CLI is
// called with an argument list, never through a shell.
//
//   GH_REPO=owner/repo node scripts/package-tags.js
//   node scripts/package-tags.js --plan   (prints the plan, writes nothing)
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const REGISTRY = (process.env.NPM_REGISTRY_URL || "https://registry.npmjs.org").replace(/\/$/, "");
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,100}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/** The directories the publish job's "Publish ... to npm" steps enter, read
 *  from the workflow text (scripts/lib/published-packages.js reads the same
 *  steps through a YAML parser; scripts/test-package-tags.js holds the two equal). */
export function publishDirs(workflowText) {
  const dirs = [];
  const lines = String(workflowText).split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*- name: Publish .+ to npm\s*$/.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length && !/^\s*- name: /.test(lines[j]); j++) {
      const m = /^\s*cd\s+(\S+)\s*$/.exec(lines[j]);
      if (m) { dirs.push(m[1]); break; }
    }
  }
  return dirs;
}

export const tagOf = (name, version) => `${name}@${version}`;

/** What to do for one package, from what was read. */
export function plan({ tagExists, published, gitHead, commitExists }) {
  if (tagExists) return "none";
  if (!published) return "not-published";
  if (!SHA_RE.test(String(gitHead || ""))) return "no-commit-recorded";
  if (!commitExists) return "commit-not-here";
  return "tag";
}

function gh(args) {
  const r = spawnSync(process.env.GH_CMD || "gh", args, { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}
// true = present, false = absent, null = could not be read.
function exists(args) {
  const r = gh(args);
  if (r.code === 0) return true;
  if (/HTTP 404|not found|HTTP 422/i.test(r.out)) return false;
  return null;
}
// { published, gitHead } or null when the registry could not be read.
async function registryVersion(name, version) {
  try {
    const r = await fetch(`${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return { published: false, gitHead: null };
    if (!r.ok) return null;
    const doc = await r.json();
    return { published: doc?.version === version, gitHead: typeof doc?.gitHead === "string" ? doc.gitHead : null };
  } catch { return null; }
}

async function main() {
  const repo = process.env.GH_REPO;
  const dry = process.argv.includes("--plan");
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) { console.error("GH_REPO is not owner/repo."); process.exit(1); }
  const dirs = publishDirs(readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8"));
  if (!dirs.length) { console.error("deploy.yml names no published package."); process.exit(1); }
  let made = 0, unread = 0;
  for (const dir of dirs) {
    let pkg;
    try { pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")); } catch { console.error(`${dir}/package.json could not be read.`); process.exit(1); }
    if (!NAME_RE.test(String(pkg.name || "")) || !VERSION_RE.test(String(pkg.version || ""))) { console.error(`${dir}/package.json: name or version is not one a tag can carry.`); process.exit(1); }
    const tag = tagOf(pkg.name, pkg.version);
    const tagExists = exists(["api", `repos/${repo}/git/ref/tags/${tag}`]);
    if (tagExists === null) { unread++; console.log(`::warning::${tag}: the tag could not be read; left for the next run.`); continue; }
    if (tagExists) { console.log(`${tag}: tag present -> none`); continue; }
    const reg = await registryVersion(pkg.name, pkg.version);
    if (!reg) { unread++; console.log(`::warning::${tag}: the registry could not be read; left for the next run.`); continue; }
    const commitExists = reg.published && SHA_RE.test(String(reg.gitHead || "")) ? exists(["api", `repos/${repo}/commits/${reg.gitHead}`, "--jq", ".sha"]) : false;
    if (commitExists === null) { unread++; console.log(`::warning::${tag}: the commit could not be read; left for the next run.`); continue; }
    const step = plan({ tagExists, published: reg.published, gitHead: reg.gitHead, commitExists });
    console.log(`${tag}: ${step}${step === "tag" ? ` at ${reg.gitHead}` : ""}`);
    if (step !== "tag" || dry) continue;
    const r = gh(["api", "--method", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${reg.gitHead}`]);
    if (r.code !== 0) { unread++; console.log(`::warning::${tag}: the tag could not be created (exit ${r.code}); left for the next run.`); continue; }
    made++;
  }
  console.log(`package tags: ${made} created, ${unread} left for the next run, ${dirs.length} packages read.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
