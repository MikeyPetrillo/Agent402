#!/usr/bin/env node
// The prepared Railway IaC file (.railway/railway.ts) declares every build and
// deploy setting the web, facilitator and worker services hold, and cannot reach
// past those three services: a named partial (so resources it does not declare
// are left alone), unmanaged variables, the web service's and the facilitator's repo source kept,
// the worker's idle sleep kept. The Config as Code files that once carried
// those settings are retired: none is in the repository, and the runbook's
// table records each setting the IaC file declares.
//
// Offline. The file is loaded with Node's type stripping, and `railway/iac` is
// replaced by a recorder, so CI needs no SDK install and no Railway access.
//   node scripts/test-railway-iac.js
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const STUB = `
export const defineRailway = (fn) => fn;
export const project = (name, def) => ({ name, ...def });
export const service = (name, config = {}) => ({ type: "service", name, config });
export const github = (repo, options = {}) => ({ type: "github", repo, ...options });
`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "railway/iac") return { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true };
    return next(specifier, context);
  },
});

const mod = await import(pathToFileURL(join(ROOT, ".railway/railway.ts")).href);
const proj = mod.default({ environment: "production", isEnvironment: (n) => n === "production" });
const byName = Object.fromEntries((proj.resources || []).map((r) => [r.name, r]));

ok(typeof mod.partial === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(mod.partial), `the file exports a named partial (${mod.partial}), so an apply only manages what it declares`);
ok(proj.variables?.managed === false, "variables are unmanaged: no service variable is declared, changed or deleted");
ok(Object.keys(byName).sort().join(",") === "agent402,agent402-facilitator,agent402-worker", `it declares exactly the three services the cutover has to cover (${Object.keys(byName).join(", ")})`);
ok(!proj.resources.some((r) => r.type !== "service"), "it declares no database, volume or bucket");

// Railway stops reading Config as Code files on 2027-01-01, and a new service
// cannot opt into one; none is tracked here, in any folder, so no service can
// read one from this repository. A config file is named railway.json,
// railway.toml or railway.<anything>.json/.toml, or names Railway's schema, or
// sits in a folder named railway (the railway/ folder once held two).
const isConfigFileName = (base) => /^railway(\.[^/]+)?\.(json|toml)$/i.test(base);
const isRetiredConfig = (rel, text) => {
  const parts = rel.split("/");
  const base = parts[parts.length - 1];
  if (isConfigFileName(base)) return true;
  if (/\.(json|toml)$/i.test(base) && parts.slice(0, -1).some((d) => d.toLowerCase() === "railway")) return true;
  return /\.(json|toml)$/i.test(base) && /railway\.(com|app)\/railway\.schema\.json/.test(text);
};
{
  const { execFileSync } = await import("node:child_process");
  let tracked = [];
  try {
    tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch (e) { ok(false, `git ls-files lists the repository (${e.message})`); }
  ok(tracked.length > 100, `the walk reads the repository's files (${tracked.length})`);
  const found = tracked.filter((rel) => {
    if (!/\.(json|toml)$/i.test(rel) || rel.split("/").includes("node_modules")) return false;
    let text = "";
    try { text = readFileSync(join(ROOT, rel), "utf8"); } catch { return isRetiredConfig(rel, ""); }
    return isRetiredConfig(rel, text);
  });
  ok(found.length === 0, `no Railway config file anywhere in the repository${found.length ? ` (found: ${found.join(", ")})` : ""}`);
  for (const file of ["railway.facilitator.json", "railway.worker.json", "railway.json", "railway.toml", "railway/facilitator.json", "railway/worker.json"]) {
    ok(!existsSync(join(ROOT, file)), `${file} is not in the repository`);
  }
  // Controls: the rule catches every shape a config file has taken, and
  // passes the IaC folder's own package files and ordinary JSON.
  const caught = ["railway.json", "railway.toml", "railway.worker.json", "deploy/railway.facilitator.toml", "railway/facilitator.json", "railway/worker.json", "Railway/x.toml", "infra/svc.json"];
  const texts = { "infra/svc.json": '{ "$schema": "https://railway.com/railway.schema.json" }' };
  ok(caught.every((f) => isRetiredConfig(f, texts[f] || "{}")), "control: the rule catches root, nested, railway/ folder and schema-named config files");
  const passed = [".railway/package.json", ".railway/package-lock.json", "package.json", "scripts/repeat-use-shapes.json", "docs/railway-iac-migration.md", "railway-notes.json"];
  ok(passed.every((f) => !isRetiredConfig(f, "{}")), "control: the IaC folder's package files and other JSON pass");
}
const runbook = readFileSync(join(ROOT, "docs/railway-iac-migration.md"), "utf8");
const row = (label) => (runbook.split("\n").find((l) => l.startsWith(`| ${label} |`)) || "").split("|").map((c) => c.trim());
const replicasOf = (deploy) => Object.values(deploy.multiRegionConfig || {}).reduce((n, r) => n + (r?.numReplicas || 0), 0);
for (const [name, col] of [["agent402-facilitator", 2], ["agent402-worker", 3], ["agent402", 4]]) {
  const web = name === "agent402";
  const cfg = byName[name]?.config || {};
  const { build = {}, deploy = {} } = cfg;
  if (web) ok(build.builder === "RAILPACK" && !("dockerfilePath" in build) && existsSync(join(ROOT, "Dockerfile")), `${name}: keeps the builder it holds, and the root Dockerfile Railway builds with exists`);
  else {
    ok(build.builder === "DOCKERFILE", `${name}: builds with its Dockerfile`);
    ok(typeof build.dockerfilePath === "string" && existsSync(join(ROOT, build.dockerfilePath)), `${name}: the Dockerfile path exists (${build.dockerfilePath})`);
  }
  ok(deploy.restartPolicyType === "ON_FAILURE" && deploy.restartPolicyMaxRetries === 5, `${name}: restart policy ON_FAILURE with 5 retries`);
  ok(replicasOf(deploy) === 1 && !("numReplicas" in deploy), `${name}: one replica, declared by region alone (a second count beside it reads as a change in the plan)`);
  ok(JSON.stringify(deploy.multiRegionConfig) === JSON.stringify({ "us-west2": { numReplicas: 1 } }), `${name}: one replica in us-west2 (${JSON.stringify(deploy.multiRegionConfig)})`);
  ok(deploy.healthcheckPath === (web ? "/health/ready" : "/health") && Number.isInteger(deploy.healthcheckTimeout) && deploy.healthcheckTimeout > 0, `${name}: healthcheck /health (${deploy.healthcheckTimeout} s)`);
  ok(!("env" in cfg) && !("variables" in cfg), `${name}: declares no variables`);
  ok(!("networking" in cfg) && !("domains" in cfg) && !("volumeMounts" in cfg), `${name}: declares no domain and no volume`);
  // The runbook table is the record of the service's settings: each value the
  // IaC file declares is written there, so the two cannot drift apart.
  ok(row("Builder")[col] === `\`${build.builder}\``, `${name}: the runbook records the builder`);
  ok(web ? /^none set .*root `Dockerfile`/.test(row("Dockerfile")[col]) : row("Dockerfile")[col] === `\`${build.dockerfilePath}\``, `${name}: the runbook records the Dockerfile path (${row("Dockerfile")[col]})`);
  const patterns = build.watchPatterns || [];
  ok(row("Watch patterns")[col] === (patterns.length ? patterns.map((p) => `\`${p}\``).join(", ") : "none"), `${name}: the runbook records the watch patterns (${row("Watch patterns")[col]})`);
  ok(row("Healthcheck")[col] === `\`${deploy.healthcheckPath}\`, ${deploy.healthcheckTimeout} s`, `${name}: the runbook records the healthcheck (${row("Healthcheck")[col]})`);
  ok(row("Restart policy")[col] === `\`${deploy.restartPolicyType}\`, ${deploy.restartPolicyMaxRetries} retries`, `${name}: the runbook records the restart policy`);
  ok(row("Replicas")[col] === String(replicasOf(deploy)), `${name}: the runbook records the replica count`);
  ok(row("Region")[col] === Object.keys(deploy.multiRegionConfig || {}).map((r) => `\`${r}\``).join(", "), `${name}: the runbook records the region (${row("Region")[col]})`);
  ok(row("Overlap")[col] === (deploy.overlapSeconds ? `${deploy.overlapSeconds} s` : "none"), `${name}: the runbook records the overlap (${row("Overlap")[col]})`);
  ok(runbook.includes(`railway config migrate cutover --service ${name}\n`), `${name}: the runbook cuts it over`);
}
{
  const at = (n) => runbook.indexOf(`cutover --service ${n}\n`);
  ok(at("agent402") > at("agent402-worker") && at("agent402") > at("agent402-facilitator"), "the web service is cut over last");
  const webCfg = byName.agent402?.config || {};
  ok(webCfg.source?.type === "github" && webCfg.source?.branch === "main" && /\/Agent402$/.test(webCfg.source?.repo || ""), "agent402: keeps building from this repository's main branch");
}

const fac = byName["agent402-facilitator"]?.config || {};
ok((fac.build?.watchPatterns || []).includes("facilitator/**"), "facilitator: redeploys on facilitator/** changes");
ok(fac.source?.type === "github" && fac.source?.branch === "main" && /\/Agent402$/.test(fac.source?.repo || ""), "facilitator: keeps building from this repository's main branch (a service without source would be disconnected)");
const wrk = byName["agent402-worker"]?.config || {};
ok(!("source" in wrk), "worker: declares no source (it is deployed by upload)");
ok(wrk.deploy?.sleepApplication === true, "worker: keeps sleeping when idle");

// The SDK the owner installs to plan is pinned exactly, with a lockfile.
const pkg = JSON.parse(readFileSync(join(ROOT, ".railway/package.json"), "utf8"));
ok(/^\d+\.\d+\.\d+$/.test(pkg.dependencies?.railway || ""), `the railway SDK is pinned to an exact version (${pkg.dependencies?.railway})`);
ok(existsSync(join(ROOT, ".railway/package-lock.json")), "the SDK has a lockfile");
const lock = JSON.parse(readFileSync(join(ROOT, ".railway/package-lock.json"), "utf8"));
ok(lock.packages?.["node_modules/railway"]?.version === pkg.dependencies?.railway, "the lockfile resolves the pinned version");
// One SDK version in the repository: the server's feature-flag provider
// (src/feature-flags-railway.js) installs the same package from the root
// manifest, so the IaC plan and the server never read two typings of it.
{
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const rootLock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
  const samePin = (a, b) => /^\d+\.\d+\.\d+$/.test(a || "") && a === b;
  ok(samePin(rootPkg.dependencies?.railway, pkg.dependencies?.railway), `the root manifest and .railway pin one railway version (${rootPkg.dependencies?.railway} and ${pkg.dependencies?.railway})`);
  ok(rootLock.packages?.["node_modules/railway"]?.version === pkg.dependencies?.railway, "the root lockfile resolves that version");
  ok(!samePin("3.19.0", "3.22.0") && !samePin("^3.22.0", "^3.22.0") && samePin("3.22.0", "3.22.0"), "control: two versions, or one range, are not one pin");
}
// The project's variables policy is typed by the SDK (3.21.0 and later), so
// the call takes no cast that would hide a misspelled field.
ok(!/as Parameters<typeof project>/.test(readFileSync(join(ROOT, ".railway/railway.ts"), "utf8")), "project() is called without a cast");

// The file type-checks against the SDK it is planned with: each service
// config is checked against the SDK's service type (a readonly `as const`
// array is refused there), and the folder carries the compiler and the
// script the runbook runs.
const src = readFileSync(join(ROOT, ".railway/railway.ts"), "utf8");
ok(!/\bas const\b/.test(src), "no config object is declared `as const` (its readonly arrays do not match the SDK's mutable types)");
ok((src.match(/\}\s*satisfies IntentServiceConfig;/g) || []).length === 3, "every service config is checked against IntentServiceConfig");
ok(/^\d+\.\d+\.\d+$/.test(pkg.devDependencies?.typescript || ""), `the type checker is pinned to an exact version (${pkg.devDependencies?.typescript})`);
ok(/\btsc --noEmit\b.*\brailway\.ts\b/.test(pkg.scripts?.typecheck || ""), "the folder has a typecheck script for railway.ts");
ok(lock.packages?.["node_modules/typescript"]?.version === pkg.devDependencies?.typescript, "the lockfile resolves the pinned type checker");

// The cutoff date and the CLI floor the runbook and the IaC file state: the
// date the platform now gives for legacy config files, and the first CLI
// release whose cutover is the one the steps below describe (5.80.0 also
// switches off a service with no stored config path).
{
  const CUTOFF = "2027-01-01", SUPERSEDED = "2026-12-01", CLI_FLOOR = "5.80.0";
  ok(runbook.includes(`Railway stops reading Config as Code files on\n${CUTOFF}`) && runbook.includes(`## Owner steps before ${CUTOFF}`), `the runbook gives the ${CUTOFF} cutoff in its lead and its steps heading`);
  ok(src.includes(`Config as Code files on ${CUTOFF}`), `.railway/railway.ts gives the ${CUTOFF} cutoff`);
  ok(!runbook.includes(SUPERSEDED) && !src.includes(SUPERSEDED), `neither names the superseded ${SUPERSEDED} date`);
  const cli = /Railway CLI (\d+\.\d+\.\d+) or newer/.exec(runbook)?.[1] || "";
  const atLeast = (v, floor) => { const a = v.split(".").map(Number), b = floor.split(".").map(Number); for (let k = 0; k < 3; k++) { if (a[k] !== b[k]) return a[k] > b[k]; } return true; };
  ok(cli !== "" && atLeast(cli, CLI_FLOOR), `the runbook asks for Railway CLI ${CLI_FLOOR} or newer (it says ${cli || "none"})`);
  ok(atLeast("5.80.0", CLI_FLOOR) && atLeast("5.80.5", CLI_FLOOR) && atLeast("6.0.0", CLI_FLOOR) && !atLeast("5.76.2", CLI_FLOOR) && !atLeast("5.79.0", CLI_FLOOR), "control: the version comparison admits the floor and later, not an earlier release");
}

// The runbook names each owner step.
for (const step of ["railway config migrate status", "npm run --prefix .railway typecheck", "railway config plan", "0 to destroy", "railway config apply", "outside a CI run", "Config as Code path", "meta.build"]) {
  ok(runbook.includes(step), `the runbook covers "${step}"`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
