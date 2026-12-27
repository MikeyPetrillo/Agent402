#!/usr/bin/env node
// The workflows install the x402 CLIENT packages with `npm install --no-save
// <pkg>@<version>` at ~19 sites, and those literals drift from package.json:
// 2026-08-29 found 38 sites at 2.16 against a 2.22 server, and 2026-09-18 found
// 19 at 2.22 (and @solana/kit 5) against a 2.26 / kit-8 lock, where the root
// `overrides` would have made the old lines downgrade what npm ci installed.
// Nothing pinned them, so this does: every `<pkg>@<x.y.z>` literal in
// .github/workflows for a package the root package.json declares must equal
// the root's declared version (caret stripped). Standalone package.json files
// that ship examples (scripts/agentkit-live, examples/*) must not name an
// OLDER @x402 major.minor than the root either. Offline, fast.
import { readFileSync, readdirSync, existsSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(import.meta.url), "..", "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const strip = (v) => String(v).replace(/^[\^~]/, "");
const rootDeps = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies || {};
// Every @x402/* package ships at one version, so an @x402 literal is held to
// its own root row when package.json declares the package (one held back on
// its own keeps its row) and to the root's @x402/express otherwise; @solana/kit and @solana-program/* to their
// own root rows.
const X402_VERSION = strip(rootDeps["@x402/express"]);
ok(/^\d+\.\d+\.\d+$/.test(X402_VERSION), `root @x402/express declares an exact-looking version (${X402_VERSION})`);
const wantFor = (pkg) => rootDeps[pkg] ? strip(rootDeps[pkg]) : pkg.startsWith("@x402/") ? X402_VERSION : null;
const TRACKED = Object.keys(rootDeps).filter((k) => k === "@solana/kit" || k.startsWith("@solana-program/"));
ok(TRACKED.length >= 2, `tracks @x402/* plus ${TRACKED.length} Solana client packages from package.json (${TRACKED.join(", ")})`);

// Workflows: literal pins.
const wfDir = join(root, ".github", "workflows");
const escapeRe = (str) => str.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const re = new RegExp(`(@x402/[a-z0-9-]+|${TRACKED.map(escapeRe).join("|")})@(\\d+\\.\\d+\\.\\d+)`, "g");
const drift = [];
let seen = 0;
for (const f of readdirSync(wfDir).filter((f) => f.endsWith(".yml"))) {
  const text = readFileSync(join(wfDir, f), "utf8");
  for (const m of text.matchAll(re)) {
    seen++;
    const want = wantFor(m[1]);
    if (want && m[2] !== want) drift.push(`${f}: ${m[1]}@${m[2]} (package.json says ${want})`);
  }
}
ok(seen >= 10, `found ${seen} client pin literals across the workflows (a scan that sees none is broken)`);
ok(drift.length === 0, `every workflow client pin equals package.json${drift.length ? `:\n    ${drift.join("\n    ")}` : ""}`);

// Standalone package.json files: not behind the root on @x402 major.minor.
const mm = (v) => strip(v).split(".").slice(0, 2).map(Number);
const behind = [];
const standalone = [join(root, "scripts", "agentkit-live", "package.json"), ...(existsSync(join(root, "examples")) ? readdirSync(join(root, "examples")).map((d) => join(root, "examples", d, "package.json")) : [])].filter(existsSync);
for (const p of standalone) {
  const deps = { ...(JSON.parse(readFileSync(p, "utf8")).dependencies || {}) };
  for (const [k, v] of Object.entries(deps)) {
    if (!k.startsWith("@x402/")) continue;
    const [ra, rb] = mm(X402_VERSION); const [a, b] = mm(v);
    if (a < ra || (a === ra && b < rb)) behind.push(`${p.replace(root + "/", "")}: ${k} ${v} (root ${X402_VERSION})`);
  }
}
ok(standalone.length >= 2, `checked ${standalone.length} standalone package.json files`);
ok(behind.length === 0, `no standalone example pins an @x402 minor behind the root${behind.length ? `:\n    ${behind.join("\n    ")}` : ""}`);

// Standalone package.json files: not behind this repository's own packages
// either. An example that names agent402-tollbooth at ^0.3.1 installs a
// release eleven minors old, without what its README now describes (three
// examples did: ^0.3.1, ^0.9.3 and an exact 0.10.0 client). A registry range
// must reach the major.minor the repository holds for that package; a
// `file:` dependency is the checkout itself. An exact pin is held to the
// same major.minor, not the patch, since a lockfile cannot name a release
// before it is published.
{
  const own = new Map();
  const ownDirs = ["mcp", "client", "tollbooth", "receipt-verify", "openclaw", ...(existsSync(join(root, "adapters")) ? readdirSync(join(root, "adapters")).map((d) => join("adapters", d)) : [])];
  for (const d of ownDirs) {
    const p = join(root, d, "package.json");
    if (!existsSync(p)) continue;
    const j = JSON.parse(readFileSync(p, "utf8"));
    if (j.name && j.version && !j.private) own.set(j.name, j.version);
  }
  ok(own.size >= 10 && own.has("agent402-tollbooth") && own.has("agent402-client"), `read ${own.size} packages this repository publishes`);
  /** Why a declared range does not reach the repository's version, or null. */
  const staleOwnPin = (range, version) => {
    if (/^(?:file|link|workspace):/.test(range)) return null;
    const m = /^[\^~]?(\d+)\.(\d+)\.(\d+)$/.exec(range);
    if (!m) return `${range} is not a plain version or caret range`;
    const [ra, rb] = mm(version);
    return Number(m[1]) < ra || (Number(m[1]) === ra && Number(m[2]) < rb) ? `${range} is behind ${version}` : null;
  };
  const stale = [];
  let ownSeen = 0;
  for (const p of standalone) {
    const j = JSON.parse(readFileSync(p, "utf8"));
    for (const [k, v] of Object.entries({ ...(j.dependencies || {}), ...(j.devDependencies || {}) })) {
      if (!own.has(k)) continue;
      ownSeen++;
      const why = staleOwnPin(v, own.get(k));
      if (why) stale.push(`${p.replace(root + "/", "")}: ${k} ${why}`);
    }
  }
  ok(ownSeen >= 8, `checked ${ownSeen} dependencies on this repository's own packages in the standalone files`);
  ok(stale.length === 0, `no standalone example pins one of this repository's packages a minor behind${stale.length ? `:\n    ${stale.join("\n    ")}` : ""}`);
  // Controls: the three pins as they were, and the forms that pass.
  ok(staleOwnPin("^0.3.1", "0.14.7") && staleOwnPin("^0.9.3", "0.14.7") && staleOwnPin("0.10.0", "0.15.2"), "control: ^0.3.1, ^0.9.3 and an exact 0.10.0 are behind 0.14.7 and 0.15.2");
  ok(staleOwnPin("^0.14.7", "0.14.9") === null && staleOwnPin("0.15.2", "0.15.3") === null && staleOwnPin("file:../../client", "0.15.2") === null && staleOwnPin("latest", "0.15.2") !== null, "control: a range on the current minor and a file: dependency pass; a tag is refused");
}

// Standalone lockfiles: every one `npm ci` can install from its package.json.
// agentkit-live.yml copies its pair into a scratch dir and runs `npm ci`, and
// a reader installs an example the same way; npm refuses a lockfile whose
// entries do not cover every declared dependency, so a lock edited by hand or
// by a bot that drops a nested copy breaks at install. An offline dry run on
// a scratch copy of the pair (no node_modules, no registry, no audit) makes
// the same check here; it needs the pair only, never the tree.
const desynced = [];
let locked = 0;
for (const p of standalone) {
  const lock = join(p, "..", "package-lock.json");
  if (!existsSync(lock)) continue;
  locked++;
  const dir = mkdtempSync(join(tmpdir(), "lock-sync-"));
  try {
    copyFileSync(p, join(dir, "package.json"));
    copyFileSync(lock, join(dir, "package-lock.json"));
    // A dry run reads the registry only for metadata a lock entry does not carry
    // (a peer range, for one), so it is not run offline; a desynced lock still fails.
    const r = spawnSync("npm", ["ci", "--dry-run", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    if (r.status !== 0) desynced.push(`${lock.replace(root + "/", "")}: ${(r.stderr || "").split("\n").filter((l) => /Missing|Invalid|in sync/.test(l)).slice(0, 4).join(" | ") || `exit ${r.status}`}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
ok(locked >= 2, `checked ${locked} standalone lockfiles against their package.json`);
ok(desynced.length === 0, `every standalone lockfile installs with npm ci${desynced.length ? `:\n    ${desynced.join("\n    ")}` : ""}`);

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
