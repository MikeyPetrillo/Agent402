#!/usr/bin/env node
// Every npm package the publish job ships installs clean for the person who
// installs it: the package is packed from the tree, the tarball is installed
// into an empty directory with --ignore-scripts (the way a buyer's `npm i` or
// `npx` resolves it: the package's own `overrides` do NOT apply there, npm
// reads overrides only from the root project), and `npm audit --omit=dev`
// must report no high or critical advisory.
//
// It also fails when a package's README in the tree differs from the README
// inside the published tarball of the same version: npm shows a README only
// as it was published, so a README edit needs a patch bump to reach readers.
//
// The package list is read from the deploy.yml publish job (each "Publish ...
// to npm" step's `cd <dir>`), so a package added there is audited here.
// It runs in the publish gate (a release only; scripts/test-deploy-release-order.js
// pins that), so a new upstream advisory never holds a deploy. An advisory
// that cannot be fixed yet is accepted in scripts/package-audit-accepted.json,
// keyed "<package>@<version>:<dependency>" (one exact version of ours, so the
// next release is judged afresh), each naming the advisory ids it accepts
// (GHSA ids) and a reason. Only those advisories are accepted: a newer
// advisory on the same dependency, in the same version of ours, is open and
// fails, since an entry that named only the dependency would have let it
// through unread. A missing npm fails; an
// unreachable registry (a network error, a registry 5xx) is a loud ::warning::
// and exit 0, as in scripts/socket-check.js: someone else's outage is not
// evidence about our packages, and the publish that follows needs the same
// registry anyway.
//
// The same checks run as a dry run on every dev-branch push (a step in the
// test-unit-c2 lane, skipped on main; scripts/test-deploy-release-order.js pins
// it): PACKAGE_AUDIT_DRY_RUN=1 reads a high or critical advisory as a loud
// ::warning:: instead of a failure, so an upstream advisory never holds a dev
// push, while an unbumped README or a tarball that does not install fails there,
// before the release finds it.
//
// A package that depends on a SIBLING (another package this publish job ships,
// published before it: scripts/test-deploy-release-order.js pins the order) at
// a version npm does not hold yet is installed together with that sibling's own
// packed tarball, exactly what a buyer resolves once the release is out. Each
// such sibling is named in the output. A dependency on a version that is
// neither on npm nor the sibling's tree version still fails the install.
//
//   node scripts/test-package-audit.js            # every published package
//   PACKAGE_AUDIT_DRY_RUN=1 node scripts/test-package-audit.js
//   PACKAGE_AUDIT_ONLY=mcp,client node scripts/test-package-audit.js
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { publishedPackageDirs, siblingDependencyNames } from "./lib/published-packages.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const GHSA_ID = /^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/i;
const isHigh = (severity) => severity === "high" || severity === "critical";
// The high and critical advisories behind one entry of an audit answer, by
// id (lower case). An entry's `via` holds advisories (objects, each with the
// advisory's address) and the names of other entries it gets its advisories
// through; those are followed. An advisory whose address names no GHSA id is
// kept under that address, so it can match no accepted id.
export function advisoryIdsOf(vulnerabilities, name, seen = new Set()) {
  const ids = new Set();
  if (seen.has(name)) return ids;
  seen.add(name);
  for (const via of vulnerabilities?.[name]?.via || []) {
    if (typeof via === "string") { for (const id of advisoryIdsOf(vulnerabilities, via, seen)) ids.add(id); continue; }
    if (!via || typeof via !== "object" || !isHigh(via.severity)) continue;
    const last = String(via.url || "").split("/").pop() || "";
    ids.add(GHSA_ID.test(last) ? last.toLowerCase() : `unnamed:${String(via.url || via.source || via.title || "advisory")}`);
  }
  return ids;
}
// High and critical counts from an `npm audit --json` answer (npm 7+ shape),
// each named entry with the ids of the advisories behind it.
export function highFindings(auditJson) {
  const v = auditJson?.metadata?.vulnerabilities || {};
  const all = auditJson?.vulnerabilities || {};
  const high = Object.entries(all).filter(([, x]) => isHigh(x?.severity));
  const names = high.map(([n, x]) => `${n} (${x.severity})`);
  const findings = high.map(([n, x]) => ({ name: n, label: `${n} (${x.severity})`, ids: [...advisoryIdsOf(all, n)].sort() }));
  return { count: Number(v.high || 0) + Number(v.critical || 0), names, findings };
}
// The advisories of one finding that `entry` (an accepted entry, or
// undefined) does not accept. A finding with no entry, or one whose
// advisories could not be read (no id at all), is open whole.
export function openAdvisories(finding, entry) {
  if (!entry) return finding.ids.length ? finding.ids : ["not accepted"];
  if (!finding.ids.length) return ["its advisories could not be read"];
  return finding.ids.filter((id) => !entry.advisories.has(id));
}

const ACCEPTED_FILE = join(ROOT, "scripts", "package-audit-accepted.json");
const warn = (msg) => console.log(`\n::warning::${msg}\n[package-audit] ${msg}`);
export const dryRun = (env = process.env) => env.PACKAGE_AUDIT_DRY_RUN === "1";

// An npm failure that says the registry could not be reached, as opposed to
// an answer from it (a 404, an ERESOLVE, an audit with findings).
export function registryUnreachable(text) {
  return /\b(ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|socket hang up|network request to .* failed|E50[0-4]|50[0-4] (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out))\b/i.test(String(text || ""));
}

// npm's answer when the registry lists a version and its tarball is not
// served (yet): a 404 on the tarball URL itself, not on the package.
export function tarballNotServedYet(text) {
  return /\bE404\b/.test(String(text || "")) && /404 Not Found - GET \S+\/-\/\S+\.tgz\b/.test(String(text || ""));
}

// The accepted list: { "<package>@<version>:<dependency>": { advisories: ["GHSA-...", ...], reason: "..." } }.
// An entry is kept as { advisories: a Set of ids in lower case, reason }.
export function readAccepted(raw) {
  const out = new Map(), bad = [];
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  if (!obj) return { accepted: out, bad: ["the file is not a JSON object"] };
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("_")) continue;
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+[^:]*:(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(k)) bad.push(`${k}: key is not "<package>@<version>:<dependency>"`);
    else if (!v || typeof v !== "object" || Array.isArray(v)) bad.push(`${k}: needs { advisories, reason } (an entry names the advisories it accepts)`);
    else if (!Array.isArray(v.advisories) || v.advisories.length === 0 || !v.advisories.every((id) => typeof id === "string" && GHSA_ID.test(id))) bad.push(`${k}: needs the GHSA ids it accepts`);
    else if (typeof v.reason !== "string" || v.reason.trim().length < 20) bad.push(`${k}: needs a reason`);
    else out.set(k, { advisories: new Set(v.advisories.map((id) => id.toLowerCase())), reason: v.reason });
  }
  return { accepted: out, bad };
}

const npm = (args, opts = {}) => execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20, ...opts });

// Pack the package in `pkgDir` into `work` and install it into an empty host
// directory with --ignore-scripts, the way a buyer's `npm i` resolves it. A
// dependency on a sibling (`siblings`: name -> directory in this repo) whose
// tree version npm does not hold yet (`published(name, version)` false) is
// packed too and installed in the same command, as it will be on npm once the
// publish job has shipped it; siblings of siblings likewise. Anything else
// resolves from the registry alone, so a version that is neither on npm nor a
// sibling's tree version fails here.
export function buyerInstall(pkgDir, work, siblings, published) {
  const pack = (dir) => join(work, npm(["pack", "--silent", "--pack-destination", work], { cwd: dir }).trim().split("\n").filter(Boolean).pop());
  const tarballs = [pack(pkgDir)];
  const siblingsUsed = [];
  const seen = new Set();
  const names = new Set(siblings.keys());
  const queue = [JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))];
  while (queue.length) {
    const p = queue.shift();
    seen.add(p.name);
    for (const n of siblingDependencyNames(p, names)) {
      if (seen.has(n)) continue;
      seen.add(n);
      const dir = siblings.get(n);
      const sp = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (published(sp.name, sp.version)) continue;
      tarballs.unshift(pack(dir));
      siblingsUsed.push(`${sp.name}@${sp.version} (not on npm yet)`);
      queue.push(sp);
    }
  }
  const host = join(work, "host");
  execFileSync("mkdir", ["-p", host]);
  writeFileSync(join(host, "package.json"), JSON.stringify({ name: "a402-audit-host", private: true, version: "0.0.0" }));
  let installed = false, installErr = "";
  for (let attempt = 1; attempt <= 2 && !installed; attempt++) {
    try {
      npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--silent", ...tarballs], { cwd: host });
      installed = true;
    } catch (e) { installErr = String(e?.stderr || e?.message || e).slice(-600); }
  }
  return { installed, installErr, siblingsUsed, host };
}

// Whether npm holds name@version. An unreachable registry throws, so it is
// never read as "not published".
const onNpmCache = new Map();
function onNpm(name, version) {
  const key = `${name}@${version}`;
  if (onNpmCache.has(key)) return onNpmCache.get(key);
  let held = false;
  try { held = npm(["view", key, "version"]).trim() === version; }
  catch (e) {
    const why = String(e?.stderr || e?.message || e);
    if (registryUnreachable(why)) throw e;
    held = false;
  }
  onNpmCache.set(key, held);
  return held;
}

const unread = [];

async function main() {
  // Offline controls of the two readers, so a blind parser cannot pass.
  {
    const wf = "jobs:\n  publish:\n    steps:\n      - name: Publish a to npm\n        run: |\n          cd adapters/a\n          npm publish\n      - name: Verify\n        run: cd nope\n";
    const d = publishedPackageDirs(wf);
    ok(d.length === 1 && d[0] === "adapters/a", `control: the publish-step reader takes only "Publish ... to npm" steps (${JSON.stringify(d)})`);
    const h = highFindings({ metadata: { vulnerabilities: { low: 2, high: 1, critical: 0 } }, vulnerabilities: { ws: { severity: "high" }, x: { severity: "low" } } });
    ok(h.count === 1 && h.names.join() === "ws (high)", `control: a high advisory is counted and named (${h.count}, ${h.names})`);
    ok(highFindings({ metadata: { vulnerabilities: { low: 3, moderate: 1 } } }).count === 0, "control: low and moderate advisories are not counted");
    ok(registryUnreachable("npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/x failed") && registryUnreachable("npm error code E503") && !registryUnreachable("npm error code ERESOLVE") && !registryUnreachable("npm error code E404"), "control: a network failure or registry 5xx reads unreachable; ERESOLVE and 404 do not");
    const why = "held by a pinned dependency with no patched release; drop on the next bump";
    const a = readAccepted({ _note: "x", "a402-example@1.2.3:ws": { advisories: ["GHSA-aaaa-bbbb-cccc"], reason: why }, "client:ws": { advisories: ["GHSA-aaaa-bbbb-cccc"], reason: why }, "x@1.0.0:y": { advisories: ["GHSA-aaaa-bbbb-cccc"], reason: "" }, "x@1.0.0:old": why, "x@1.0.0:none": { advisories: [], reason: why }, "x@1.0.0:cve": { advisories: ["CVE-2026-0001"], reason: why }, "x@1.0.0:no-list": { reason: why } });
    ok(a.accepted.size === 1 && a.accepted.has("a402-example@1.2.3:ws") && a.bad.length === 6, `control: an accepted entry needs an exact version, the GHSA ids it accepts and a reason; a bare reason, as entries were once written, is refused (${a.accepted.size} kept, ${a.bad.length} refused)`);
    // An entry accepts its own advisories only: a newer advisory on the same dependency, direct or reached through another package, is open.
    const adv = (id, severity = "high") => ({ source: 1, name: "ws", url: `https://github.com/advisories/${id}`, severity });
    const answer = (wsVia) => ({ metadata: { vulnerabilities: { high: 2 } }, vulnerabilities: { ws: { severity: "high", via: wsVia }, viem: { severity: "high", via: ["ws"] }, loop: { severity: "high", via: ["loop", "viem"] }, low: { severity: "low", via: [adv("GHSA-llll-llll-llll", "low")] } } });
    const entry = a.accepted.get("a402-example@1.2.3:ws");
    const known = highFindings(answer([adv("GHSA-AAAA-BBBB-CCCC")])), newer = highFindings(answer([adv("GHSA-aaaa-bbbb-cccc"), adv("GHSA-nnnn-eeee-wwww"), adv("GHSA-mmmm-mmmm-mmmm", "moderate")])), unnamed = highFindings(answer([{ source: 7, name: "ws", url: "https://example.test/advisory/7", severity: "critical" }])), blank = highFindings(answer([]));
    const openOf = (h) => h.findings.map((f) => openAdvisories(f, entry).join("+") || "none").join(" ");
    ok(known.findings.length === 3 && openOf(known) === "none none none" && openOf(newer) === "ghsa-nnnn-eeee-wwww ghsa-nnnn-eeee-wwww ghsa-nnnn-eeee-wwww" && openAdvisories(known.findings[0], undefined).join() === "ghsa-aaaa-bbbb-cccc",
      `control: an accepted entry covers the advisories it names, on the dependency and on what reaches it, and a newer advisory on the same dependency is open (${openOf(known)} | ${openOf(newer)})`);
    ok(unnamed.findings.length === 3 && unnamed.findings.every((f) => openAdvisories(f, entry).join().startsWith("unnamed:")) && blank.findings.length === 3 && blank.findings.every((f) => openAdvisories(f, entry).join() === "its advisories could not be read"), `control: an advisory with no GHSA id, or a finding whose advisories cannot be read, is never accepted (${openOf(blank)})`);
    ok(tarballNotServedYet("npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/a/-/a-1.0.0.tgz - Not found") && !tarballNotServedYet("npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/a - Not found") && !tarballNotServedYet("npm error code ERESOLVE"), "control: a 404 on a listed version's tarball reads not served yet; a 404 on the package does not");
    ok(dryRun({ PACKAGE_AUDIT_DRY_RUN: "1" }) && !dryRun({}) && !dryRun({ PACKAGE_AUDIT_DRY_RUN: "true" }), "control: the dry run is on only for PACKAGE_AUDIT_DRY_RUN=1");
  }

  let accepted = new Map();
  {
    let raw = null;
    try { raw = JSON.parse(readFileSync(ACCEPTED_FILE, "utf8")); } catch (e) { raw = null; }
    const r = readAccepted(raw);
    ok(raw && !r.bad.length, `scripts/package-audit-accepted.json reads, every entry keyed to one version, with the advisory ids it accepts and a reason${r.bad.length ? ` (${r.bad.join("; ")})` : ""}`);
    accepted = r.accepted;
  }

  let npmVersion = "";
  try { npmVersion = npm(["--version"]).trim(); } catch (e) { npmVersion = ""; }
  ok(Boolean(npmVersion), `npm is available (${npmVersion || "missing"}); a missing npm fails`);
  if (!npmVersion) return;

  try { npm(["ping"]); } catch (e) {
    const why = String(e?.stderr || e?.message || e);
    if (registryUnreachable(why)) { warn(`the npm registry is unreachable (${(why.split("\n").find((l) => registryUnreachable(l)) || why).trim().slice(0, 160)}): the consumer-install audit did NOT run on this release`); return; }
    ok(false, `npm ping answered with an error that is not a network failure (${why.slice(-300)})`);
    return;
  }

  let dirs = publishedPackageDirs();
  ok(dirs.length >= 14 && ["mcp", "client", "openclaw", "tollbooth", "adapters/eliza"].every((d) => dirs.includes(d)),
    `the publish job's npm packages are read (${dirs.length}: ${dirs.join(", ")})`);
  const siblings = new Map(dirs.map((d) => [JSON.parse(readFileSync(join(ROOT, d, "package.json"), "utf8")).name, join(ROOT, d)]));

  // Controls of the buyer install, on fixture packages: a package with no
  // sibling dependency installs alone; one on a sibling's tree version that
  // npm does not hold is installed with that sibling's tarball and names it;
  // a version that is neither on npm nor the sibling's tree version fails, and
  // so does one on a package that is not a sibling at all.
  {
    const clientVersion = JSON.parse(readFileSync(join(ROOT, "client", "package.json"), "utf8")).version;
    const fixtures = mkdtempSync(join(tmpdir(), "a402-pkg-audit-fixtures-"));
    const fixture = (name, dependencies) => {
      const d = join(fixtures, name);
      execFileSync("mkdir", ["-p", d]);
      writeFileSync(join(d, "package.json"), JSON.stringify({ name, version: "1.0.0", private: true, main: "index.js", ...(dependencies ? { dependencies } : {}) }));
      writeFileSync(join(d, "index.js"), "module.exports = {};\n");
      return d;
    };
    const run = (dir, sibs, published) => {
      const work = mkdtempSync(join(fixtures, "work-"));
      return buyerInstall(dir, work, sibs, published);
    };
    try {
      const alone = run(fixture("a402-audit-fixture-alone"), siblings, onNpm);
      ok(alone.installed && alone.siblingsUsed.length === 0, `control: a package with no sibling dependency installs alone${alone.installed ? "" : ` (${alone.installErr})`}`);
      const withSib = run(fixture("a402-audit-fixture-on-client", { "agent402-client": clientVersion }), siblings, () => false);
      ok(withSib.installed && withSib.siblingsUsed.length === 1 && withSib.siblingsUsed[0].startsWith(`agent402-client@${clientVersion} `),
        `control: a dependency on a sibling's tree version npm does not hold installs with that sibling's tarball and names it (${withSib.siblingsUsed.join(", ") || withSib.installErr})`);
      const beyond = run(fixture("a402-audit-fixture-beyond", { "agent402-client": ">=99.0.0" }), siblings, () => false);
      ok(!beyond.installed && !registryUnreachable(beyond.installErr), "control: a sibling version that is neither on npm nor the sibling's tree version fails the install");
      const stranger = run(fixture("a402-audit-fixture-stranger", { "agent402-client": "99.0.0" }), new Map(), () => false);
      ok(!stranger.installed && stranger.siblingsUsed.length === 0 && !registryUnreachable(stranger.installErr), "control: a version not on npm, with no sibling to supply it, fails the install");
    } finally { rmSync(fixtures, { recursive: true, force: true }); }
  }

  const only = String(process.env.PACKAGE_AUDIT_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (only.length) {
    if (process.env.CI) { ok(false, "PACKAGE_AUDIT_ONLY narrows the run and is refused under CI"); return; }
    dirs = dirs.filter((d) => only.includes(d));
  }

  for (const dir of dirs) {
    const pkgDir = join(ROOT, dir);
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const label = `${pkg.name}@${pkg.version}`;
    const work = mkdtempSync(join(tmpdir(), "a402-pkg-audit-"));
    try {
      // 1. Pack the tree's package and install it the way a consumer does,
      //    beside the packed tarball of every sibling it needs that npm does
      //    not hold yet.
      const { installed, installErr, siblingsUsed, host } = buyerInstall(pkgDir, work, siblings, onNpm);
      const label2 = siblingsUsed.length ? ` with the sibling tarball${siblingsUsed.length > 1 ? "s" : ""} it needs before npm holds ${siblingsUsed.length > 1 ? "them" : "it"} (${siblingsUsed.join(", ")})` : "";
      if (!installed && registryUnreachable(installErr)) { unread.push(`${label}: install`); continue; }
      ok(installed, `${label}: the packed tarball installs into an empty directory with --ignore-scripts${label2}${installed ? "" : ` (${installErr})`}`);
      if (!installed) continue;

      // 2. npm audit of what the consumer got. Exit 1 means findings; the
      //    JSON is on stdout either way. No JSON at all is an unread audit.
      let out = "";
      try { out = npm(["audit", "--omit=dev", "--json"], { cwd: host }); }
      catch (e) { out = String(e?.stdout || ""); }
      let audit = null;
      try { audit = JSON.parse(out); } catch { audit = null; }
      const read = Boolean(audit && audit.metadata && !audit.error);
      if (!read && registryUnreachable(JSON.stringify(audit?.error || out))) { unread.push(`${label}: audit`); continue; }
      ok(read, `${label}: npm audit answered${read ? "" : ` (${String(audit?.error?.summary || out).slice(0, 300)})`}`);
      if (!read) continue;
      const h = highFindings(audit);
      // A finding is accepted only when every advisory behind it is one its entry names.
      const open = h.findings.map((f) => ({ f, left: openAdvisories(f, accepted.get(`${pkg.name}@${pkg.version}:${f.name}`)) })).filter((x) => x.left.length).map((x) => `${x.f.label}: ${x.left.join(", ")}`);
      const kept = h.findings.length - open.length;
      const auditLine = `${label}: npm audit --omit=dev finds no high or critical advisory in a consumer install${kept ? ` beyond ${kept} accepted` : ""}${open.length ? ` (${open.length}: ${open.join(", ")})` : ""}`;
      if (open.length && dryRun()) warn(`dry run, not a failure here (the release gate fails on it): ${auditLine}`);
      else ok(open.length === 0, auditLine);

      // 3. A README edited after its version was published never reaches npm.
      let published = false;
      try { published = npm(["view", `${pkg.name}@${pkg.version}`, "version"]).trim() === pkg.version; } catch { published = false; }
      if (!published) { ok(true, `${label}: not on npm yet; its README ships with this version`); continue; }
      const reg = join(work, "registry");
      execFileSync("mkdir", ["-p", reg]);
      // A version the registry lists whose tarball it does not serve yet (a
      // release minutes old, still reaching the registry's edge) is unread,
      // never a verdict on the README.
      let regTgz = "";
      try { regTgz = npm(["pack", "--silent", "--pack-destination", reg, `${pkg.name}@${pkg.version}`], { cwd: reg }).trim().split("\n").filter(Boolean).pop(); }
      catch (e) {
        const why = String(e?.stderr || e?.message || e);
        if (registryUnreachable(why) || tarballNotServedYet(why)) { unread.push(`${label}: published README`); continue; }
        throw e;
      }
      execFileSync("tar", ["-xzf", join(reg, regTgz), "-C", reg]);
      const pubReadme = join(reg, "package", "README.md");
      const treeReadme = join(pkgDir, "README.md");
      const same = existsSync(pubReadme) && existsSync(treeReadme) && readFileSync(pubReadme, "utf8") === readFileSync(treeReadme, "utf8");
      ok(same, `${label}: the README in the tree is the one published with ${pkg.version}${same ? "" : " (it changed after publishing: bump the patch version so npm shows it)"}`);
    } catch (e) {
      if (registryUnreachable(String(e?.stderr || e?.message || e))) { unread.push(`${label}: sibling read`); continue; }
      ok(false, `${label}: ${String(e?.stderr || e?.message || e).slice(-600)}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

await main();
if (unread.length) warn(`the npm registry could not be reached for ${unread.length} step(s) (${unread.join(", ")}): those were NOT audited on this release`);
console.log(`\ntest-package-audit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
