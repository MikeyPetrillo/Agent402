#!/usr/bin/env node
// CycloneDX SBOMs for the server and every published npm package, built by
// scripts/sbom.js (offline, from a lockfile, no new dependency). The deploy
// workflow's `sbom` job runs this on every push to main and uploads the
// directory as a workflow artifact; nothing it writes is committed.
//
// The server's SBOM reads the committed package-lock.json with development
// packages left out: the tree the Docker image installs (`npm ci --omit=dev`).
// A package with its own lockfile is read the same way. A package without one
// is resolved in a scratch copy of its package.json (`npm install
// --package-lock-only --ignore-scripts`: a lockfile is written, nothing is
// downloaded into node_modules and no package code runs), which is the tree a
// fresh install of that version resolves to today. A dependency on a sibling
// (another package this repo publishes) whose tree version npm does not hold
// yet is resolved from that sibling's own packed tarball, as it will be on npm
// once the publish job has shipped it, siblings of siblings likewise (the rule
// scripts/test-package-audit.js installs by): a release whose packages need an
// unreleased sibling still gets its SBOMs.
//
//   node scripts/sbom-release.js --out sbom
//   node scripts/sbom-release.js --out sbom --only server,mcp
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, copyFileSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSbom } from "./sbom.js";
// The sbom job installs nothing, so this file imports node built-ins and
// ./sbom.js only (scripts/test-ci-gating.js): the rule below is the one
// scripts/lib/published-packages.js siblingDependencyNames applies.
function siblingDependencyNames(pkg, siblingNames) {
  const names = new Set();
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = pkg && typeof pkg[field] === "object" && pkg[field] ? pkg[field] : {};
    for (const n of Object.keys(deps)) if (siblingNames.has(n)) names.add(n);
  }
  return [...names].sort();
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The directories the publish job releases from. scripts/test-sbom-ci.js
// holds this list equal to that job's `cd <dir>` lines.
export const PACKAGE_DIRS = [
  "mcp", "tollbooth", "client", "openclaw", "receipt-verify",
  "adapters/openai-tools", "adapters/anthropic-tools", "adapters/ai-sdk", "adapters/langchain",
  "adapters/openai-agents", "adapters/llamaindex", "adapters/strands", "adapters/agentkit",
  "adapters/eliza", "adapters/google-adk", "adapters/virtuals-game",
];

/** The file an SBOM is written under: the package name, a scope folded in. */
export function sbomFileName(pkgName) {
  return `${String(pkgName).replace(/^@/, "").replace(/\//g, "__")}.cdx.json`;
}

const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/** The published packages by name: name -> absolute directory. */
export function siblingDirs(dirs = PACKAGE_DIRS, root = ROOT) {
  return new Map(dirs.map((d) => [JSON.parse(readFileSync(join(root, d, "package.json"), "utf8")).name, resolve(root, d)]));
}

/** True when npm holds `name@version` (one `npm view`); a failed read is "not held", so the tree's tarball stands in. */
export function onNpm(name, version, { npmBin = NPM } = {}) {
  const r = spawnSync(npmBin, ["view", `${name}@${version}`, "version"], { encoding: "utf8" });
  return r.status === 0 && String(r.stdout || "").trim() === version;
}

/**
 * The siblings of the package `pkg` (and of those, likewise) whose tree
 * version npm does not hold: [{ name, version, dir }]. `siblings` is name ->
 * directory, `published(name, version)` asks npm.
 */
export function unpublishedSiblings(pkg, siblings, published) {
  const out = [];
  const seen = new Set([pkg?.name]);
  const names = new Set(siblings.keys());
  const queue = [pkg];
  while (queue.length) {
    const p = queue.shift();
    for (const n of siblingDependencyNames(p, names)) {
      if (seen.has(n)) continue;
      seen.add(n);
      const dir = siblings.get(n);
      const sp = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (published(sp.name, sp.version)) continue;
      out.push({ name: sp.name, version: sp.version, dir });
      queue.push(sp);
    }
  }
  return out;
}

/**
 * The package.json the scratch resolve reads: `pkg` with each unreleased
 * sibling (`tarballs`: name -> a file name in the scratch directory) named by
 * its tarball, both where the package depends on it directly and, through
 * `overrides`, wherever a sibling depends on it (npm requires the two specs to
 * be equal).
 */
export function withSiblingTarballs(pkg, tarballs) {
  if (!tarballs.size) return pkg;
  const out = JSON.parse(JSON.stringify(pkg));
  const overrides = { ...(out.overrides || {}) };
  for (const [name, file] of tarballs) {
    const spec = `file:./${file}`;
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) if (out[field] && out[field][name] !== undefined) out[field][name] = spec;
    overrides[name] = spec;
  }
  out.overrides = overrides;
  return out;
}

/** The lockfile text for the package at `dir` (repo-relative; "." is the server). */
export function lockTextFor(dir, { npmBin = NPM, siblings = siblingDirs(), published = (n, v) => onNpm(n, v, { npmBin }), log = () => {} } = {}) {
  const abs = resolve(ROOT, dir);
  for (const f of ["npm-shrinkwrap.json", "package-lock.json"]) if (existsSync(join(abs, f))) return readFileSync(join(abs, f), "utf8");
  const scratch = mkdtempSync(join(tmpdir(), "a402-sbom-"));
  try {
    const pkg = JSON.parse(readFileSync(join(abs, "package.json"), "utf8"));
    const tarballs = new Map();
    for (const sib of unpublishedSiblings(pkg, siblings, published)) {
      const r = spawnSync(npmBin, ["pack", "--silent", "--ignore-scripts", "--pack-destination", scratch], { cwd: sib.dir, encoding: "utf8" });
      const file = String(r.stdout || "").trim().split("\n").filter(Boolean).pop();
      if (r.status !== 0 || !file || !existsSync(join(scratch, file))) throw new Error(`npm could not pack the sibling ${sib.name}@${sib.version} (exit ${r.status}): ${(r.stderr || "").slice(-400)}`);
      tarballs.set(sib.name, file);
      log(`${pkg.name}: ${sib.name}@${sib.version} is not on npm yet; resolved from its tree tarball`);
    }
    if (tarballs.size) writeFileSync(join(scratch, "package.json"), JSON.stringify(withSiblingTarballs(pkg, tarballs), null, 2) + "\n");
    else copyFileSync(join(abs, "package.json"), join(scratch, "package.json"));
    const r = spawnSync(npmBin, ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--workspaces=false"], { cwd: scratch, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`npm could not resolve ${dir} (exit ${r.status}): ${(r.stderr || "").slice(-800)}`);
    return readFileSync(join(scratch, "package-lock.json"), "utf8");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const out = resolve(arg("--out") || "sbom");
  const only = arg("--only") ? new Set(arg("--only").split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const dirs = [".", ...PACKAGE_DIRS].filter((d) => !only || only.has(d === "." ? "server" : d));
  mkdirSync(out, { recursive: true });
  let failed = 0;
  for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
    try {
      const bom = buildSbom(lockTextFor(dir, { log: (m) => console.log(m) }), { omitDev: true });
      if (bom.metadata.component.name !== pkg.name) throw new Error(`the lockfile names ${bom.metadata.component.name}, not ${pkg.name}`);
      const file = sbomFileName(pkg.name);
      writeFileSync(join(out, file), JSON.stringify(bom, null, 2) + "\n");
      console.log(`${pkg.name}@${pkg.version}: ${bom.components.length} components -> ${file}`);
    } catch (e) {
      failed++;
      console.error(`${pkg.name}: ${e.message}`);
    }
  }
  if (failed) { console.error(`${failed} SBOM(s) failed`); process.exit(1); }
}
