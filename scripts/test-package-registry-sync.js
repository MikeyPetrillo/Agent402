// Every published package's repo version against its registry, and every
// package's agent402-client floor against the supported client.
//
// The packages: the npm directories the deploy.yml publish job enters
// (scripts/lib/published-packages.js), the earlier names' forwarding releases
// under renamed/ (scripts/lib/package-renames.js), and the PyPI packages in
// PY_PACKAGES below, each published by its own workflow on a version tag.
//
// Per package, from the registry (one bounded read each):
//   the registry holds the repo version         -> ok
//   the read failed (network, timeout, 5xx)     -> not measured, named in the log
//   the repo version is not on the registry     -> a release is owed. It is
//     pending when the version's release tag exists (PyPI: the tag starts the
//     publish workflow; npm: <name>@<version>, made after a publish) or, for an
//     npm package, when this run is a publish run (AGENT402_PUBLISH_RUN=true:
//     deploy.yml's [publish] marker or a publish dispatch). Otherwise it FAILS
//     on main and WARNS on any other branch, where the batch's own [publish]
//     commit or tag is still to come.
//   the registry's latest is above the repo     -> the same rule: a release the
//     repository does not hold.
// The floor: every agent402-client range a published package declares starts
// at or above SUPPORTED_CLIENT_MIN (scripts/lib/client-floor.js), on every
// branch, since a range that admits a deprecated client is what a buyer installs.
//
// Controls, offline: a stub registry answering equal, older and newer versions
// and failing; a floor below, at and above the minimum.
//
//   node scripts/test-package-registry-sync.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishedPackageDirs } from "./lib/published-packages.js";
import { PACKAGE_RENAMES, shimDir } from "./lib/package-renames.js";
import { SUPPORTED_CLIENT_MIN, compareVersions, rangeFloor, floorSupported } from "./lib/client-floor.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const NPM = (process.env.NPM_REGISTRY_URL || "https://registry.npmjs.org").replace(/\/$/, "");
const PYPI = (process.env.PYPI_URL || "https://pypi.org").replace(/\/$/, "");
const READ_MS = 10_000;
let pass = 0, fail = 0, warn = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The PyPI packages. `tag` is the tag that starts the package's publish
// workflow; a forwarding release rides its new name's tag.
export const PY_PACKAGES = Object.freeze([
  { dir: "adapters/langchain-py", workflow: "publish-langchain-py.yml", tagPrefix: "langchain-py-v" },
  { dir: "adapters/virtuals-game-py", workflow: "publish-virtuals-game-py.yml", tagPrefix: "virtuals-game-py-v" },
  { dir: "renamed/agent402-langchain-py", workflow: "publish-langchain-py.yml", tagPrefix: "langchain-py-v", ridesWith: "adapters/langchain-py" },
]);

/** A PyPI package's name and version: [project] name, and its static version or
 *  the __version__ of the file hatch reads (tool.hatch.version path). */
export function pyPackage(pyproject, readRel) {
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1] || null;
  let version = /^\s*version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1] || null;
  if (!version && /dynamic\s*=\s*\[[^\]]*"version"/.test(pyproject)) {
    const path = /\[tool\.hatch\.version\][^[]*?\bpath\s*=\s*"([^"]+)"/s.exec(pyproject)?.[1];
    const src = path ? readRel(path) : null;
    version = src ? (/^__version__\s*=\s*"([^"]+)"/m.exec(src)?.[1] || null) : null;
  }
  return { name, version };
}

async function readJson(fetchImpl, url) {
  const r = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(READ_MS) });
  if (r.status === 404) return { status: 404, doc: null };
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return { status: r.status, doc: await r.json() };
}

/** { has, latest } from the registry, or null when it could not be read. */
export async function registryState(registry, name, version, fetchImpl = fetch) {
  try {
    if (registry === "npm") {
      const one = await readJson(fetchImpl, `${NPM}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`);
      if (one.status !== 404 && one.doc?.version === version) return { has: true, latest: null };
      const latest = await readJson(fetchImpl, `${NPM}/${encodeURIComponent(name)}/latest`);
      return { has: false, latest: latest.doc?.version ?? null };
    }
    const one = await readJson(fetchImpl, `${PYPI}/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`);
    if (one.status !== 404 && one.doc?.info?.version === version) return { has: true, latest: null };
    const all = await readJson(fetchImpl, `${PYPI}/pypi/${encodeURIComponent(name)}/json`);
    return { has: false, latest: all.doc?.info?.version ?? null };
  } catch { return null; }
}

/** The verdict for one package: { level: ok|warn|fail|unmeasured, why }. */
export function verdict({ registry, repoVersion, state, tagExists, onMain, publishRun }) {
  if (!state) return { level: "unmeasured", why: "the registry could not be read" };
  if (state.has) return { level: "ok", why: `the registry holds ${repoVersion}` };
  const cmp = state.latest ? compareVersions(repoVersion, state.latest) : 1;
  const what = cmp === null ? `the registry's latest ${state.latest} cannot be compared with ${repoVersion}`
    : cmp > 0 ? `${repoVersion} is not on the registry (latest ${state.latest ?? "none"})`
      : `the registry's latest ${state.latest} is not ${repoVersion} and the registry does not hold it`;
  if (tagExists === true) return { level: "ok", why: `${what}; its release tag exists (publish pending)` };
  if (registry === "npm" && publishRun) return { level: "ok", why: `${what}; this run publishes it` };
  if (!onMain) return { level: "warn", why: `${what}; a release (${registry === "npm" ? "a [publish] commit" : "its version tag"}) is owed before or at the merge` };
  if (tagExists === null) return { level: "unmeasured", why: `${what}; the release tag could not be read` };
  return { level: "fail", why: `${what}, no release tag exists and no publish is running` };
}

/** Whether a tag exists on origin: true, false, or null when it could not be read. */
function tagOnOrigin(tag) {
  const r = spawnSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { cwd: ROOT, encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0 || r.error) return null;
  return r.stdout.trim().length > 0;
}

function onMainBranch() {
  if (process.env.GITHUB_REF) return process.env.GITHUB_REF === "refs/heads/main";
  const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() === "main";
}

/** The client ranges a package.json declares that start below the supported client. */
export function lowClientRanges(pkg, min = SUPPORTED_CLIENT_MIN) {
  const out = [];
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const range = pkg?.[field]?.["agent402-client"];
    if (range !== undefined && !floorSupported(range, min)) out.push(`${field} "${range}"`);
  }
  return out;
}

// --- controls (offline) ------------------------------------------------------
const stub = (table) => async (url) => {
  const hit = Object.entries(table).find(([k]) => url.endsWith(k));
  if (!hit) return { status: 404, ok: false, json: async () => ({}) };
  if (hit[1] === "throw") throw new Error("network down");
  if (hit[1] === 503) return { status: 503, ok: false, json: async () => ({}) };
  return { status: 200, ok: true, json: async () => hit[1] };
};
{
  const eq = await registryState("npm", "pkg-a", "1.2.3", stub({ "/pkg-a/1.2.3": { version: "1.2.3" } }));
  ok(eq?.has === true, "control: a registry holding the repo version reads in sync");
  ok(verdict({ registry: "npm", repoVersion: "1.2.3", state: eq, tagExists: false, onMain: true }).level === "ok", "control: in sync passes on main");

  const older = await registryState("npm", "pkg-a", "1.2.4", stub({ "/pkg-a/latest": { version: "1.2.3" } }));
  ok(older?.has === false && older.latest === "1.2.3", `control: a registry one release behind reads its latest (${JSON.stringify(older)})`);
  ok(verdict({ registry: "npm", repoVersion: "1.2.4", state: older, tagExists: false, onMain: true }).level === "fail", "control: repo newer, no tag, no publish run, on main FAILS");
  ok(verdict({ registry: "npm", repoVersion: "1.2.4", state: older, tagExists: false, onMain: false }).level === "warn", "control: the same on a batch branch warns");
  ok(verdict({ registry: "npm", repoVersion: "1.2.4", state: older, tagExists: false, onMain: true, publishRun: true }).level === "ok", "control: an npm package in a publish run is pending, not a failure");
  ok(verdict({ registry: "pypi", repoVersion: "1.2.4", state: older, tagExists: false, onMain: true, publishRun: true }).level === "fail", "control: a PyPI package is not published by deploy.yml's publish run");
  ok(verdict({ registry: "pypi", repoVersion: "1.2.4", state: older, tagExists: true, onMain: true }).level === "ok", "control: a PyPI package whose version tag exists is pending");
  ok(verdict({ registry: "pypi", repoVersion: "1.2.4", state: older, tagExists: null, onMain: true }).level === "unmeasured", "control: an unreadable tag on main is not measured, never a pass");

  const newer = await registryState("pypi", "pkg-b", "1.2.3", stub({ "/pypi/pkg-b/json": { info: { version: "1.3.0" } } }));
  ok(newer?.has === false && newer.latest === "1.3.0", "control: a PyPI registry ahead of the repo reads its latest");
  ok(verdict({ registry: "pypi", repoVersion: "1.2.3", state: newer, tagExists: false, onMain: true }).level === "fail", "control: registry ahead of the repo FAILS on main");
  const never = await registryState("npm", "pkg-c", "0.1.0", stub({}));
  ok(never?.has === false && never.latest === null && verdict({ registry: "npm", repoVersion: "0.1.0", state: never, tagExists: false, onMain: true }).level === "fail", "control: a package never published, on main, FAILS");

  ok(await registryState("npm", "pkg-a", "1.2.3", stub({ "/pkg-a/1.2.3": "throw" })) === null, "control: a network failure reads null");
  ok(await registryState("pypi", "pkg-a", "1.2.3", stub({ "/pypi/pkg-a/1.2.3/json": 503 })) === null, "control: a 5xx reads null");
  ok(verdict({ registry: "npm", repoVersion: "1.2.3", state: null, onMain: true }).level === "unmeasured", "control: an unread registry is not measured");

  const py = pyPackage('[project]\nname = "x-y"\ndynamic = ["version"]\n[tool.hatch.version]\npath = "x/__init__.py"\n', (p) => (p === "x/__init__.py" ? '"""doc"""\n__version__ = "0.2.2"\n' : null));
  ok(py.name === "x-y" && py.version === "0.2.2", `control: a dynamic PyPI version is read from hatch's file (${JSON.stringify(py)})`);
  ok(pyPackage('[project]\nname = "z"\nversion = "0.1.7"\n', () => null).version === "0.1.7", "control: a static PyPI version is read");

  // The floor rule, with the shapes the packages use.
  ok(lowClientRanges({ dependencies: { "agent402-client": ">=0.12.2 <1.0.0" } }).length === 1, "control: a floor below the supported client fails");
  ok(lowClientRanges({ dependencies: { "agent402-client": `>=${SUPPORTED_CLIENT_MIN} <1.0.0` } }).length === 0, "control: a floor at the supported client passes");
  ok(lowClientRanges({ peerDependencies: { "agent402-client": "^0.14.0" } }).length === 0, "control: a caret floor above it passes");
  ok(lowClientRanges({ dependencies: { "agent402-client": "*" } }).length === 1 && lowClientRanges({ dependencies: { "agent402-client": "^0.1.0" } }).length === 1, "control: a star or an old caret fails");
  ok(lowClientRanges({ optionalDependencies: { "agent402-client": "0.12.9 || 0.14.0" } }).length === 1, "control: a range shape the rule cannot read fails");
  ok(lowClientRanges({ dependencies: { zod: "^3.0.0" } }).length === 0, "control: a package without the client is not read");
  ok(rangeFloor(">=0.13.0 <1.0.0") === "0.13.0" && rangeFloor("~0.13.2") === "0.13.2", "control: the floor parser reads the range's lowest version");
}

// --- the repository ----------------------------------------------------------
const npmDirs = [...publishedPackageDirs(), ...PACKAGE_RENAMES.filter((r) => r.registry === "npm").map(shimDir)];
const packages = [];
for (const dir of npmDirs) {
  const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
  if (pkg.private) continue;
  packages.push({ registry: "npm", dir, name: pkg.name, version: pkg.version, pkg });
}
for (const p of PY_PACKAGES) {
  const src = readFileSync(join(ROOT, p.dir, "pyproject.toml"), "utf8");
  const { name, version } = pyPackage(src, (rel) => (existsSync(join(ROOT, p.dir, rel)) ? readFileSync(join(ROOT, p.dir, rel), "utf8") : null));
  ok(Boolean(name && version), `${p.dir}: name and version read (${name}@${version})`);
  const wf = existsSync(join(ROOT, ".github/workflows", p.workflow)) ? readFileSync(join(ROOT, ".github/workflows", p.workflow), "utf8") : "";
  ok(wf.includes(`- "${p.tagPrefix}*"`) && wf.includes(p.dir), `${p.dir}: ${p.workflow} publishes it on the ${p.tagPrefix}* tag`);
  packages.push({ registry: "pypi", dir: p.dir, name, version, py: p });
}
ok(packages.filter((p) => p.registry === "npm").length >= 20 && packages.filter((p) => p.registry === "pypi").length === PY_PACKAGES.length,
  `the package list reads every npm and PyPI package (${packages.length})`);

// The floor, on every published npm package.
for (const p of packages.filter((q) => q.registry === "npm")) {
  const low = lowClientRanges(p.pkg);
  if (low.length || p.pkg.dependencies?.["agent402-client"] || p.pkg.peerDependencies?.["agent402-client"]) {
    ok(low.length === 0, `${p.name}: its agent402-client range starts at ${SUPPORTED_CLIENT_MIN} or later${low.length ? ` (${low.join(", ")})` : ""}`);
  }
}

// The registries.
const onMain = onMainBranch();
const publishRun = process.env.AGENT402_PUBLISH_RUN === "true";
const versionOf = Object.fromEntries(packages.map((p) => [p.dir, p.version]));
const results = await Promise.all(packages.map(async (p) => {
  const state = await registryState(p.registry, p.name, p.version);
  let tagExists = false;
  if (state && !state.has) {
    const tag = p.registry === "npm" ? `${p.name}@${p.version}` : `${p.py.tagPrefix}${versionOf[p.py.ridesWith || p.dir]}`;
    tagExists = tagOnOrigin(tag);
    p.tag = tag;
  }
  return { p, v: verdict({ registry: p.registry, repoVersion: p.version, state, tagExists, onMain, publishRun }) };
}));
let unmeasured = 0;
const owed = [];
for (const { p, v } of results) {
  const label = `${p.registry} ${p.name}@${p.version} (${p.dir})`;
  if (v.level === "ok") ok(true, `${label}: ${v.why}`);
  else if (v.level === "fail") { ok(false, `${label}: ${v.why}`); owed.push(p); }
  else if (v.level === "warn") { warn++; owed.push(p); console.log(`WARN - ${label}: ${v.why}`); }
  else { unmeasured++; console.log(`not measured - ${label}: ${v.why}`); }
}
if (owed.length) {
  const npmOwed = owed.filter((p) => p.registry === "npm");
  const tags = [...new Set(owed.filter((p) => p.registry === "pypi").map((p) => p.tag))];
  if (npmOwed.length) console.log(`release owed on npm: ${npmOwed.map((p) => `${p.name}@${p.version}`).join(", ")} (publishes on a [publish] commit subject on main)`);
  if (tags.length) console.log(`release owed on PyPI: push the tag(s) ${tags.join(", ")}`);
}
if (unmeasured) console.log(`note: ${unmeasured} package(s) not measured: a registry or the tag list could not be read, so their release state is unknown this run (the floor rule and the controls above ran in full).`);

console.log(`\n${pass} passed, ${fail} failed, ${warn} warned, ${unmeasured} not measured (${onMain ? "main" : "not main"}${publishRun ? ", publish run" : ""})`);
process.exit(fail ? 1 : 0);
