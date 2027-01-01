#!/usr/bin/env node
// The client's breaking change reaches only a buyer who chose it.
//
// agent402-client 1.0.0 changed the code of the error a paid tool throws with
// no way to pay, from "WALLET_REQUIRED" to "PAYMENT_SETUP_REQUIRED". Seven
// published adapters install the client through a range. Every release of
// theirs before the change stops its range under 1.0.0, so a fresh install of
// one of those releases keeps a 0.x client and the earlier code. Had the
// change shipped as a 0.x client, those ranges would have taken it: an
// installed adapter nobody touched would have started reporting another code.
//
// This holds the two halves that make that true, with no registry read:
//   * each adapter that installs the client asks for 1.0.0 or later, under
//     the next major, and the client this tree ships is inside that range;
//   * the range each of those adapters published last before the change
//     (LAST_BEFORE, read from the npm registry on 2026-12-31) does not admit
//     1.0.0, nor the client this tree ships.
// The four adapters with their own errors.js install no client at all; a
// client dependency added to one of them fails here until it is listed.
//
// The same change shipped in the four adapters that carry their own errors.js
// and in the two Python packages, and one more kind of install could have
// taken it unasked: each earlier package name's last release only forwards to
// its new name through a range (renamed/, scripts/lib/package-renames.js). So
// this also holds, with no registry read:
//   * each forwarding range in the tree is the one the registry holds
//     (PUBLISHED_FORWARD, read from npm and PyPI on 2026-12-31), and it refuses
//     the first release of its new name that carries the new code
//     (FIRST_NEW_CODE) and the release this tree ships;
//   * the two Python packages ship as 1.0.0 or later, since the forwarding
//     release on PyPI takes every release of its new name under 1.0: a 0.x
//     release with the new code would have reached an install of the earlier
//     name;
//   * no Python package the tree publishes depends on another of ours, but
//     for that forwarding release.
//
// A later breaking change in the client moves it to the next major in the
// same way: raise the adapters' ranges with it and add the versions published
// before it to LAST_BEFORE. A later breaking change in any package a
// forwarding release installs ships in a version its PUBLISHED_FORWARD range
// refuses, and is added to FIRST_NEW_CODE.
//
//   node scripts/test-client-major-floor.js
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rangeFloor, compareVersions } from "./lib/client-floor.js";
import { PACKAGE_RENAMES, shimDir, forwardRange } from "./lib/package-renames.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));

/** The first client version that carries the new code. */
const BREAKING_CLIENT = "1.0.0";

/** Each adapter that installs agent402-client: the last version it published
 *  before the change, and that version's client range. */
const LAST_BEFORE = Object.freeze({
  "agent402-action-provider": { version: "0.5.2", range: ">=0.15.3 <1.0.0" },
  "agent402-messages-tools": { version: "0.6.6", range: ">=0.15.4 <1.0.0" },
  "agent402-actions-plugin": { version: "0.6.4", range: ">=0.15.4 <1.0.0" },
  "agent402-function-tools": { version: "0.6.6", range: ">=0.15.4 <1.0.0" },
  "agent402-function-calling": { version: "0.6.6", range: ">=0.15.4 <1.0.0" },
  "agent402-agent-loop-tools": { version: "0.6.5", range: ">=0.15.4 <1.0.0" },
  "agent402-worker-functions": { version: "0.3.2", range: ">=0.15.3 <1.0.0" },
});
/** The last client published before the change. */
const LAST_CLIENT_BEFORE = "0.16.0";

/** Whether a range admits a plain x.y.z version, for the two shapes the
 *  packages have published: ">=a.b.c <d.e.f" and a caret. Null for any other
 *  shape: a range this cannot read is a failure, never a pass. */
export function admits(range, version) {
  const r = String(range ?? "").trim();
  let m = /^>=\s*(\d+\.\d+\.\d+)\s+<\s*(\d+\.\d+\.\d+)$/.exec(r);
  if (m) return compareVersions(version, m[1]) >= 0 && compareVersions(version, m[2]) < 0;
  m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(r);
  if (m) {
    const [maj, min, pat] = m.slice(1).map(Number);
    // A caret holds the leftmost digit that is not zero.
    const upper = maj > 0 ? `${maj + 1}.0.0` : min > 0 ? `0.${min + 1}.0` : `0.0.${pat + 1}`;
    return compareVersions(version, `${maj}.${min}.${pat}`) >= 0 && compareVersions(version, upper) < 0;
  }
  return null;
}
ok(admits(">=0.15.4 <1.0.0", "0.16.0") === true && admits(">=0.15.4 <1.0.0", "0.17.0") === true && admits(">=0.15.4 <1.0.0", "1.0.0") === false && admits(">=0.15.4 <1.0.0", "0.15.3") === false,
  "control: a range that ends under 1.0.0 admits a later 0.x client and refuses 1.0.0");
ok(admits("^0.15.4", "0.15.9") === true && admits("^0.15.4", "0.16.0") === false && admits("^1.0.0", "1.4.2") === true && admits("^1.0.0", "2.0.0") === false && admits("^0.0.3", "0.0.4") === false,
  "control: a caret holds the leftmost digit that is not zero");
ok(admits(">=1.0.0", "1.0.0") === null && admits("*", "1.0.0") === null && admits("latest", "1.0.0") === null && admits(">=1.0.0 <2.0.0 || 3.x", "1.0.0") === null,
  "control: an open range, a star, a tag and a union are not read as admitting or refusing");
ok(admits(">=1.0.0 <2.0.0", "1.0.0") === true && admits(">=1.0.0 <2.0.0", "0.16.0") === false && admits(">=1.0.0 <2.0.0", "2.0.0") === false,
  "control: the new range admits 1.x only");

const client = readJson("client/package.json");
ok(client.name === "agent402-client" && compareVersions(client.version, BREAKING_CLIENT) >= 0,
  `the client this tree ships is ${BREAKING_CLIENT} or later (${client.version})`);

// The code the client carries, so the version and the behavior stay one fact.
{
  const errors = await import(new URL("../client/errors.js", import.meta.url).href);
  const e = new errors.WalletRequiredError("x");
  ok(e.code === "PAYMENT_SETUP_REQUIRED" && e.legacyCode === "WALLET_REQUIRED" && e instanceof errors.WalletRequiredError && e.name === "WalletRequiredError",
    `that client names the code PAYMENT_SETUP_REQUIRED and keeps the earlier one as legacyCode (${e.code}, ${e.legacyCode})`);
}

// Every adapter directory, by whether its manifest names the client anywhere.
const FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];
const withClient = [], without = [];
for (const dir of readdirSync(join(ROOT, "adapters")).sort()) {
  const p = join("adapters", dir, "package.json");
  if (!existsSync(join(ROOT, p))) continue;
  const pkg = readJson(p);
  const ranges = FIELDS.filter((f) => pkg[f] && Object.hasOwn(pkg[f], "agent402-client")).map((f) => ({ field: f, range: pkg[f]["agent402-client"] }));
  (ranges.length ? withClient : without).push({ dir, name: pkg.name, version: pkg.version, ranges });
}
ok(JSON.stringify(withClient.map((a) => a.name).sort()) === JSON.stringify(Object.keys(LAST_BEFORE).sort()),
  `the adapters that install the client are the ${Object.keys(LAST_BEFORE).length} listed in LAST_BEFORE (${withClient.map((a) => a.name).join(", ")})`);
ok(without.length >= 4 && without.every((a) => existsSync(join(ROOT, "adapters", a.dir, "errors.js"))),
  `every other adapter installs no client and ships its own errors.js (${without.map((a) => a.name).join(", ")})`);

for (const a of withClient) {
  ok(a.ranges.length === 1 && a.ranges[0].field === "dependencies", `${a.name}: the client is a dependency, named once`);
  const range = a.ranges[0].range;
  const floor = rangeFloor(range);
  ok(floor !== null && compareVersions(floor, BREAKING_CLIENT) >= 0, `${a.name}: its client range "${range}" starts at ${BREAKING_CLIENT} or later`);
  ok(admits(range, client.version) === true, `${a.name}: that range admits the client this tree ships (${client.version})`);
  ok(admits(range, LAST_CLIENT_BEFORE) === false, `${a.name}: that range refuses the last client before the change (${LAST_CLIENT_BEFORE})`);
  const nextMajor = `${Number(client.version.split(".")[0]) + 1}.0.0`;
  ok(admits(range, nextMajor) === false, `${a.name}: that range stops under the next major (${nextMajor})`);
  const before = LAST_BEFORE[a.name];
  if (!before) continue;
  ok(compareVersions(a.version, before.version) > 0, `${a.name}: this version (${a.version}) is later than the last one before the change (${before.version})`);
}

for (const [name, { version, range }] of Object.entries(LAST_BEFORE)) {
  ok(admits(range, BREAKING_CLIENT) === false && admits(range, client.version) === false,
    `${name}@${version}: its published client range "${range}" does not admit ${BREAKING_CLIENT}, nor the client this tree ships (${client.version})`);
  ok(admits(range, LAST_CLIENT_BEFORE) === true, `${name}@${version}: that range still installs the last client before the change (${LAST_CLIENT_BEFORE})`);
}

// ---- The forwarding releases and the Python packages ----

/** The first release of each package that carries the new code, by registry
 *  and current name. agent402-model-provider is not here: it has no such error. */
const FIRST_NEW_CODE = Object.freeze({
  "npm:agent402-client": BREAKING_CLIENT,
  "npm:agent402-action-provider": "0.6.0",
  "npm:agent402-messages-tools": "0.7.0",
  "npm:agent402-actions-plugin": "0.7.0",
  "npm:agent402-function-tools": "0.7.0",
  "npm:agent402-function-calling": "0.7.0",
  "npm:agent402-agent-loop-tools": "0.7.0",
  "npm:agent402-worker-functions": "0.4.0",
  "npm:agent402-stream-tools": "0.6.0",
  "npm:agent402-structured-tools": "0.6.0",
  "npm:agent402-dev-kit-tools": "0.5.0",
  "npm:agent402-runner-tools": "0.5.0",
  "pypi:agent402-structured-tools": "1.0.0",
  "pypi:agent402-worker-functions": "1.0.0",
});

/** What each registry holds for the forwarding release of an earlier name, by
 *  registry and current name: its version and its range on the current name
 *  (read on 2026-12-31). `earlier` lists every older release of the earlier
 *  name that also depends on the current name. */
const PUBLISHED_FORWARD = Object.freeze({
  "npm:agent402-function-calling": { version: "0.2.3", range: "^0.3.0" },
  "npm:agent402-messages-tools": { version: "0.2.3", range: "^0.3.0" },
  "npm:agent402-runner-tools": { version: "0.1.15", range: "^0.2.0" },
  "npm:agent402-dev-kit-tools": { version: "0.1.15", range: "^0.2.0" },
  "npm:agent402-action-provider": { version: "0.2.2", range: "^0.3.0" },
  "npm:agent402-structured-tools": { version: "0.2.14", range: "^0.3.0" },
  "npm:agent402-function-tools": { version: "0.2.3", range: "^0.3.0" },
  "npm:agent402-stream-tools": { version: "0.2.15", range: "^0.3.0" },
  "npm:agent402-actions-plugin": { version: "0.3.3", range: "^0.4.0" },
  "npm:agent402-agent-loop-tools": { version: "0.2.3", range: "^0.3.0" },
  "npm:agent402-model-provider": { version: "0.6.3", range: "^0.7.0" },
  "pypi:agent402-structured-tools": { version: "0.1.8", range: ">=0.2.0,<1", earlier: { "0.1.7": ">=0.2.0,<0.3" } },
});

/** The Python packages the tree publishes under their current names, and the
 *  last version of each on PyPI before the change. */
const PYTHON_PACKAGES = Object.freeze({
  "adapters/langchain-py": { name: "agent402-structured-tools", module: "agent402_structured_tools", lastBefore: "0.3.3" },
  "adapters/virtuals-game-py": { name: "agent402-worker-functions", module: "agent402_worker_functions", lastBefore: "0.2.3" },
});

/** The clauses of a pip requirement's version part, sorted, for the one shape
 *  these packages publish: ">=" and "<" clauses on plain numeric versions.
 *  Null for any other shape (==, ~=, !=, a wildcard, a pre-release). */
function pipClauses(spec) {
  const parts = String(spec ?? "").split(",").map((c) => c.trim());
  const out = [];
  for (const c of parts) {
    const m = /^(>=|<)\s*(\d+(?:\.\d+){0,2})$/.exec(c);
    if (!m) return null;
    const v = m[2].split(".");
    while (v.length < 3) v.push("0");
    out.push({ op: m[1], version: v.join(".") });
  }
  return out.length ? out.sort((a, b) => (a.op + a.version < b.op + b.version ? -1 : 1)) : null;
}
/** Whether such a requirement admits a plain x.y.z release. Null when it cannot be read. */
export function pipAdmits(spec, version) {
  const clauses = pipClauses(spec);
  if (!clauses || compareVersions(version, version) !== 0) return null;
  return clauses.every((c) => (c.op === ">=" ? compareVersions(version, c.version) >= 0 : compareVersions(version, c.version) < 0));
}
const samePip = (a, b) => pipClauses(a) !== null && JSON.stringify(pipClauses(a)) === JSON.stringify(pipClauses(b));
ok(pipAdmits(">=0.2.0,<1", "0.3.3") === true && pipAdmits(">=0.2.0,<1", "0.4.0") === true && pipAdmits(">=0.2.0,<1", "1.0.0") === false && pipAdmits("<1,>=0.2.0", "1.0.0") === false && pipAdmits(">=0.2.0,<1", "0.1.9") === false && pipAdmits(">=0.2.0,<0.3", "0.3.0") === false,
  "control: a pip requirement that ends under 1 admits a later 0.x release and refuses 1.0.0");
ok(pipAdmits(">=0.2.0", "1.0.0") === true && pipAdmits(">=0.2.0,<2", "1.0.0") === true,
  "control: a pip requirement with no upper bound, or one under 2, admits 1.0.0");
ok(pipAdmits("~=0.3.0", "1.0.0") === null && pipAdmits("==0.3.*", "1.0.0") === null && pipAdmits("", "1.0.0") === null && pipAdmits(">=0.2.0,<1", "1.0.0rc1") === null,
  "control: a pip requirement of another shape, or a version that is not x.y.z, is not read as admitting or refusing");
ok(samePip("<1,>=0.2.0", ">=0.2.0,<1") && samePip(">=0.2.0,<1.0.0", ">=0.2.0,<1") && !samePip(">=0.2.0,<2", ">=0.2.0,<1") && !samePip(">=0.2.0", ">=0.2.0,<1"),
  "control: two pip requirements are the same when their clauses are, in any order");

/** A Python package's version: the __version__ of the file hatch reads. */
const pyVersion = (dir, module) => (/^__version__ = "([^"]+)"/m.exec(readFileSync(join(ROOT, dir, module, "__init__.py"), "utf8")) || [])[1] || null;
/** The quoted requirement strings of a pyproject.toml's dependency lists. */
const pyRequirements = (dir) => {
  const toml = readFileSync(join(ROOT, dir, "pyproject.toml"), "utf8");
  const lists = [...toml.matchAll(/^(dependencies|[A-Za-z0-9_-]+)\s*=\s*\[([^\]]*)\]/gm)].filter((m) => m[1] === "dependencies" || toml.slice(0, m.index).lastIndexOf("[project.optional-dependencies]") > toml.slice(0, m.index).lastIndexOf("\n["));
  return lists.flatMap((m) => [...m[2].matchAll(/"([^"]+)"/g)].map((q) => q[1]));
};
const OURS = /^(agent402[A-Za-z0-9_.-]*)(\[[^\]]*\])?(.*)$/;

const pyVersions = {};
for (const [dir, p] of Object.entries(PYTHON_PACKAGES)) {
  const toml = readFileSync(join(ROOT, dir, "pyproject.toml"), "utf8");
  const v = pyVersion(dir, p.module);
  pyVersions[p.name] = v;
  const first = FIRST_NEW_CODE[`pypi:${p.name}`];
  ok(toml.includes(`name = "${p.name}"`) && v !== null && compareVersions(v, first) >= 0 && compareVersions(first, "1.0.0") >= 0,
    `${p.name} (PyPI): the tree ships ${v}, at or past ${first}, the first release with the new code`);
  ok(compareVersions(p.lastBefore, "1.0.0") < 0 && compareVersions(v, p.lastBefore) > 0, `${p.name} (PyPI): the last release before the change (${p.lastBefore}) is under 1.0.0`);
  const shared = readFileSync(join(ROOT, dir, p.module, "_shared.py"), "utf8");
  ok(/^PAYMENT_SETUP_REQUIRED = "PAYMENT_SETUP_REQUIRED"$/m.test(shared) && /class WalletRequiredError\([^)]*\):\n(?:\s+"""[^\n]*"""\n)?\n?\s+code = PAYMENT_SETUP_REQUIRED\n\s+legacy_code = "WALLET_REQUIRED"\n/.test(shared),
    `${p.name} (PyPI): that release names the code PAYMENT_SETUP_REQUIRED and keeps the earlier one as legacy_code`);
  const own = pyRequirements(dir).filter((q) => OURS.test(q));
  ok(pyRequirements(dir).length >= 1 && own.length === 0, `${p.name} (PyPI): it depends on no other package of ours (${own.join(", ") || "none"})`);
}
{
  const dirs = [...readdirSync(join(ROOT, "adapters")).map((d) => `adapters/${d}`), ...readdirSync(join(ROOT, "renamed")).map((d) => `renamed/${d}`)].filter((d) => existsSync(join(ROOT, d, "pyproject.toml"))).sort();
  const known = [...Object.keys(PYTHON_PACKAGES), ...PACKAGE_RENAMES.filter((r) => r.registry === "pypi").map(shimDir)].sort();
  ok(JSON.stringify(dirs) === JSON.stringify(known), `every Python package in the tree is read here (${dirs.join(", ")})`);
}

ok(JSON.stringify(PACKAGE_RENAMES.map((r) => `${r.registry}:${r.name}`).sort()) === JSON.stringify(Object.keys(PUBLISHED_FORWARD).sort()),
  `every forwarding release is in PUBLISHED_FORWARD (${PACKAGE_RENAMES.length})`);
for (const r of PACKAGE_RENAMES) {
  const key = `${r.registry}:${r.name}`;
  const pub = PUBLISHED_FORWARD[key];
  if (!pub) continue;
  const tag = `${shimDir(r)} (${r.registry}, forwards to ${r.name})`;
  const first = FIRST_NEW_CODE[key];
  const reads = r.registry === "npm" ? admits : pipAdmits;
  ok(pub.version === r.shimVersion, `${tag}: the registry's forwarding release is the tree's, ${r.shimVersion}`);
  let treeRanges, shipped;
  if (r.registry === "npm") {
    const s = readJson(`${shimDir(r)}/package.json`);
    treeRanges = FIELDS.flatMap((f) => Object.entries(s[f] || {})).map(([name, range]) => ({ name, range }));
    shipped = readJson(`${r.dir}/package.json`).version;
    ok(treeRanges.length === 1 && treeRanges[0].name === r.name && treeRanges[0].range === pub.range && forwardRange(r) === pub.range,
      `${tag}: its range in the tree is the registry's, "${pub.range}" (${treeRanges.map((t) => `${t.name}@${t.range}`).join(", ")})`);
  } else {
    treeRanges = pyRequirements(shimDir(r)).map((q) => OURS.exec(q)).filter(Boolean).map((m) => ({ name: m[1], range: m[3] }));
    shipped = pyVersions[r.name];
    ok(treeRanges.length >= 1 && pyRequirements(shimDir(r)).length === treeRanges.length && treeRanges.every((t) => t.name === r.name && samePip(t.range, pub.range)) && samePip(forwardRange(r), pub.range),
      `${tag}: every requirement in the tree is the registry's, "${pub.range}" (${treeRanges.map((t) => `${t.name}${t.range}`).join(", ")})`);
  }
  for (const [version, range] of Object.entries({ ...(pub.earlier || {}), [pub.version]: pub.range })) {
    if (first) ok(reads(range, first) === false, `${tag}: release ${version}'s range "${range}" refuses ${r.name} ${first}, the first with the new code`);
    else ok(reads(range, r.version) === true && !Object.keys(FIRST_NEW_CODE).includes(key), `${tag}: release ${version}'s range "${range}" is read, and ${r.name} has no release with the new code`);
  }
  for (const t of treeRanges) {
    if (first) ok(reads(t.range, first) === false && reads(t.range, shipped) === false, `${tag}: the tree's range "${t.range}" refuses ${r.name} ${first} and the release this tree ships (${shipped})`);
    ok(reads(t.range, r.version) === true, `${tag}: the tree's range "${t.range}" still installs ${r.name} ${r.version}`);
  }
  if (first) ok(shipped !== null && shipped !== undefined && compareVersions(shipped, first) >= 0, `${tag}: ${r.name} in this tree (${shipped}) is at or past ${first}`);
}
// The range the tree carried before this release, as a control: it would
// have handed the new code to an install of an earlier name.
ok(admits(">=0.3.0 <1.0.0", FIRST_NEW_CODE["npm:agent402-action-provider"]) === true && admits(">=0.3.0 <1.0.0", FIRST_NEW_CODE["npm:agent402-stream-tools"]) === true && pipAdmits(PUBLISHED_FORWARD["pypi:agent402-structured-tools"].range, "0.4.0") === true,
  "control: a forwarding range open up to 1.0 admits a 0.x release with the new code, on npm and on PyPI");

// Each npm package named in FIRST_NEW_CODE ships at or past that version here.
{
  const byName = new Map([["agent402-client", client.version], ...withClient.map((a) => [a.name, a.version]), ...without.map((a) => [a.name, a.version])]);
  for (const [key, first] of Object.entries(FIRST_NEW_CODE)) {
    if (!key.startsWith("npm:")) continue;
    const name = key.slice(4), v = byName.get(name);
    ok(v !== undefined && compareVersions(v, first) >= 0, `${name} (npm): the tree ships ${v}, at or past ${first}, the first release with the new code`);
  }
  const unlisted = [...byName.keys()].filter((n) => !FIRST_NEW_CODE[`npm:${n}`]);
  ok(unlisted.length === 0, `every npm adapter and the client are in FIRST_NEW_CODE (${unlisted.join(", ") || "none missing"})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
