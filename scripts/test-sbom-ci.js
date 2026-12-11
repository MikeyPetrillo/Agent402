// The deploy workflow's `sbom` job: CycloneDX SBOMs of the server and every
// published package (scripts/sbom-release.js), uploaded as a workflow artifact
// on every push to main. Pinned here: the job runs on a push to main, holds no
// secret and no write permission, installs nothing, pins its actions by SHA,
// uploads every SBOM, and gates no release (no job needs it, and it needs no
// job, so the deploy and publish conditions are unchanged). The package list
// equals the directories the publish job releases from. Then the generator
// itself, offline: a package with a lockfile and the server.
//
//   node scripts/test-sbom-ci.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";
import { PACKAGE_DIRS, sbomFileName, lockTextFor, unpublishedSiblings, withSiblingTarballs, siblingDirs } from "./sbom-release.js";
import { buildSbom } from "./sbom.js";
import { writeFileSync, mkdirSync } from "node:fs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const wf = load(expandedDeployWorkflow());
const jobs = wf.jobs || {};
const job = jobs.sbom || {};
const steps = job.steps || [];
const raw = JSON.stringify(job);

ok(!!jobs.sbom, "deploy.yml has an sbom job");
ok(String(job.if || "").replace(/\s+/g, " ").trim() === "github.event_name == 'push' && github.ref == 'refs/heads/main'", `it runs on every push to main (${job.if})`);
ok(job.needs === undefined, "it waits on no job (a skipped marker or lane never drops it)");
const dependents = Object.entries(jobs).filter(([, j]) => [].concat(j.needs || []).includes("sbom")).map(([n]) => n);
ok(dependents.length === 0, `no job needs it, so it gates no release (${dependents.join(", ") || "none"})`);
ok(!/\bsbom\b/.test(String(jobs.deploy?.if || "") + String(jobs.publish?.if || "")), "the deploy and publish conditions do not read it");
ok(JSON.stringify(job.permissions) === JSON.stringify({ contents: "read" }), `its token reads the tree and nothing else (${JSON.stringify(job.permissions)})`);
ok(!/secrets\./.test(raw) && job.environment === undefined, "it holds no secret and no deployment environment");
ok(Number.isInteger(job["timeout-minutes"]) && job["timeout-minutes"] <= 30, "it is bounded");
ok(steps.filter((s) => s.uses).every((s) => /@[0-9a-f]{40}$/.test(String(s.uses))), "every action it uses is pinned by commit SHA");
const runs = steps.map((s) => String(s.run || "")).join("\n");
ok(!/\bnpm (ci|install|i)\b|\bnpx\b/.test(runs), "no step installs packages into the runner (the generator reads lockfiles)");
const buildAt = steps.findIndex((s) => /^node scripts\/sbom-release\.js --out sbom$/.test(String(s.run || "").trim()));
const upAt = steps.findIndex((s) => /^actions\/upload-artifact@/.test(String(s.uses || "")));
ok(buildAt >= 0, "a step runs scripts/sbom-release.js --out sbom");
ok(upAt > buildAt, "the upload follows the build");
const up = steps[upAt] || {};
ok(up.with?.path === "sbom/*.cdx.json" && up.with?.["if-no-files-found"] === "error", "the upload takes every SBOM and fails when there is none");
ok(/^sbom-\$\{\{ github\.sha \}\}$/.test(String(up.with?.name || "")) && Number(up.with?.["retention-days"]) >= 30, "the artifact is named by the commit and kept at least 30 days");
ok(!steps.some((s) => s["continue-on-error"]), "no step hides its own failure");

// The package list is the publish job's: every `cd <dir>` that precedes an npm publish.
const publishRuns = (jobs.publish?.steps || []).map((s) => String(s.run || "")).filter((r) => /npm publish --provenance/.test(r));
const published = [...new Set(publishRuns.map((r) => (/\bcd ([\w./-]+)/.exec(r) || [])[1]).filter(Boolean))].sort();
ok(published.length >= 10, `the publish job's package directories are read (${published.length})`);
ok(JSON.stringify([...PACKAGE_DIRS].sort()) === JSON.stringify(published), `the SBOM list equals the published packages${JSON.stringify([...PACKAGE_DIRS].sort()) === JSON.stringify(published) ? "" : ` (sbom ${PACKAGE_DIRS.join(",")}; publish ${published.join(",")})`}`);
ok(new Set(PACKAGE_DIRS.map((d) => sbomFileName(JSON.parse(readFileSync(join(ROOT, d, "package.json"), "utf8")).name))).size === PACKAGE_DIRS.length, "every package gets its own file");
ok(sbomFileName("@scope/pkg") === "scope__pkg.cdx.json" && sbomFileName("agent402-mcp") === "agent402-mcp.cdx.json", "a scoped name folds into a file name");

// The generator, offline: the server and the one package that keeps its own lockfile.
const out = mkdtempSync(join(tmpdir(), "a402-sbom-ci-"));
try {
  const r = spawnSync(process.execPath, ["scripts/sbom-release.js", "--out", out, "--only", "server,mcp"], { cwd: ROOT, encoding: "utf8" });
  ok(r.status === 0, `the generator exits 0 for the server and mcp (${r.status}${r.stderr ? `: ${r.stderr.slice(0, 200)}` : ""})`);
  const files = readdirSync(out).sort();
  ok(JSON.stringify(files) === JSON.stringify(["agent402-mcp.cdx.json", "agent402.cdx.json"]), `it writes one file per package (${files.join(", ")})`);
  for (const f of files) {
    const bom = JSON.parse(readFileSync(join(out, f), "utf8"));
    ok(bom.bomFormat === "CycloneDX" && bom.specVersion === "1.5" && bom.components.length > 10, `${f} is a CycloneDX 1.5 document with its components (${bom.components.length})`);
    ok(!bom.components.some((c) => c.scope === "excluded"), `${f} leaves out development packages`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

// A package whose sibling's tree version npm does not hold yet (a release of
// adapters that need an unreleased client): the sibling resolves from its own
// packed tarball, siblings of siblings likewise, so the SBOM is still written.
// Fixture packages with no registry dependency, so this runs offline.
let adapterPkgOf = () => ({});
{
  const fx = mkdtempSync(join(tmpdir(), "a402-sbom-sib-"));
  try {
    const mk = (name, version, dependencies) => {
      const d = join(fx, name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "package.json"), JSON.stringify({ name, version, main: "index.js", license: "MIT", ...(dependencies ? { dependencies } : {}) }));
      writeFileSync(join(d, "index.js"), "module.exports = {};\n");
      return d;
    };
    const base = mk("a402-sbomfx-base", "0.3.0");
    const client = mk("a402-sbomfx-client", "0.15.0", { "a402-sbomfx-base": ">=0.3.0 <1.0.0" });
    const adapter = mk("a402-sbomfx-adapter", "0.5.0", { "a402-sbomfx-client": ">=0.15.0 <1.0.0" });
    const lone = mk("a402-sbomfx-lone", "1.0.0");
    const sibs = new Map([["a402-sbomfx-base", base], ["a402-sbomfx-client", client], ["a402-sbomfx-adapter", adapter]]);
    const adapterPkg = JSON.parse(readFileSync(join(adapter, "package.json"), "utf8"));
    adapterPkgOf = () => adapterPkg;
    const none = unpublishedSiblings(adapterPkg, sibs, () => false).map((x) => `${x.name}@${x.version}`);
    ok(JSON.stringify(none) === JSON.stringify(["a402-sbomfx-client@0.15.0", "a402-sbomfx-base@0.3.0"]), `an unreleased sibling and its own unreleased sibling are both found (${none.join(", ")})`);
    ok(unpublishedSiblings(adapterPkg, sibs, () => true).length === 0, "control: siblings npm holds are left to the registry");
    const rewritten = withSiblingTarballs(adapterPkg, new Map([["a402-sbomfx-client", "c.tgz"], ["a402-sbomfx-base", "b.tgz"]]));
    ok(rewritten.dependencies["a402-sbomfx-client"] === "file:./c.tgz" && rewritten.overrides["a402-sbomfx-client"] === "file:./c.tgz" && rewritten.overrides["a402-sbomfx-base"] === "file:./b.tgz" && adapterPkg.dependencies["a402-sbomfx-client"] === ">=0.15.0 <1.0.0", "the direct dependency and the override name the same tarball; the package's own manifest is not changed");
    ok(withSiblingTarballs(adapterPkg, new Map()) === adapterPkg, "control: with nothing unreleased the manifest is read as it is");
    const logs = [];
    let lock = null, err = null;
    try { lock = lockTextFor(adapter, { siblings: sibs, published: () => false, log: (m) => logs.push(m) }); } catch (e) { err = e; }
    const bom = lock ? buildSbom(lock, { omitDev: true }) : null;
    const names = (bom?.components || []).map((c) => `${c.name}@${c.version}`).sort();
    ok(!err && bom?.metadata?.component?.name === "a402-sbomfx-adapter" && JSON.stringify(names) === JSON.stringify(["a402-sbomfx-base@0.3.0", "a402-sbomfx-client@0.15.0"]), `an adapter on an unreleased client resolves through the tree tarballs (${err ? String(err.message).slice(0, 300) : names.join(", ")})`);
    ok(logs.length === 2 && logs.every((m) => /not on npm yet; resolved from its tree tarball/.test(m)), `each sibling taken from its tarball is named (${logs.length})`);
    const loneLock = lockTextFor(lone, { siblings: sibs, published: () => { throw new Error("no sibling, no read"); } });
    ok(buildSbom(loneLock).metadata.component.name === "a402-sbomfx-lone", "control: a package with no sibling dependency resolves as before, with no npm read for a sibling");
  } finally { rmSync(fx, { recursive: true, force: true }); }
  // The same sibling rule as the package audit's (scripts/lib/published-packages.js).
  const { siblingDependencyNames } = await import("./lib/published-packages.js");
  ok(JSON.stringify(unpublishedSiblings(adapterPkgOf(), new Map([["a402-x", "/nowhere"]]), () => true)) === "[]" && JSON.stringify(siblingDependencyNames({ dependencies: { b: "1" }, peerDependencies: { a: "1" }, devDependencies: { c: "1" } }, new Set(["a", "b", "c"]))) === '["a","b"]', "the sibling rule reads dependencies, peers and optionals, never dev dependencies (the audit's rule)");
  // The release list's siblings are read by name from the tree.
  const real = siblingDirs();
  // The sbom job installs nothing: the generator imports node built-ins and ./sbom.js only.
  const genSrc = readFileSync(join(ROOT, "scripts", "sbom-release.js"), "utf8");
  const genImports = [...genSrc.matchAll(/^import\s[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
  ok(genImports.every((i) => i.startsWith("node:") || i === "./sbom.js"), `the generator loads no package (${genImports.join(", ")})`);
  ok(real.get("agent402-client")?.endsWith("/client") && real.size === PACKAGE_DIRS.length, `the published packages are the siblings (${real.size})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
