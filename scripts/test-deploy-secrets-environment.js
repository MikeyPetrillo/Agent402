#!/usr/bin/env node
// The deploy and publish secrets are read only inside the protected
// environment. A secret kept in the environment "agent402 / production" is
// handed only to a job that names that environment, and the environment's
// branch policy admits main; a repository-wide secret is handed to any job on
// any branch. So every job in every workflow that reads one of the named
// secrets below declares that environment, no workflow-level `env` reads one,
// and no job passes every secret on (`secrets: inherit`, `toJSON(secrets)`)
// outside it. Canary and test keys stay repository-wide and are not listed.
//
// npm and PyPI publish through OpenID Connect (trusted publishing), so no
// registry token is stored; the token names are listed so one added later is
// held to the same rule.
//
//   node scripts/test-deploy-secrets-environment.js
import { pushAll } from "./lib/spread-safe.js";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

export const PROTECTED_ENVIRONMENT = "agent402 / production";
// Deploy: Railway. Publish: the MCP Registry signing key, the plugin registry
// token, and the registry token names that OIDC publishing makes unneeded.
export const DEPLOY_PUBLISH_SECRETS = ["RAILWAY_TOKEN", "MCP_REGISTRY_PRIVATE_KEY", "CLAWHUB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "PYPI_API_TOKEN", "PYPI_TOKEN"];

/** The secret names an expression text reads (secrets.X and secrets['X']); "*" for a read of every secret. */
export function secretReads(text) {
  const t = String(text || "");
  const out = new Set();
  for (const m of t.matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)) out.add(m[1].toUpperCase());
  for (const m of t.matchAll(/\bsecrets\s*\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g)) out.add(m[1].toUpperCase());
  if (/\bsecrets\s*\[\s*[^'"\s]/.test(t) || /toJSON\s*\(\s*secrets\s*\)/i.test(t)) out.add("*");
  return out;
}

const envName = (job) => (typeof job?.environment === "string" ? job.environment : job?.environment?.name) || "";

/** Every place in one workflow that reads a named secret outside the protected environment. */
export function workflowProblems(text, file = "workflow.yml") {
  const wf = load(text) || {};
  const problems = [], reads = [];
  const { jobs = {}, ...rest } = wf;
  for (const name of secretReads(JSON.stringify(rest))) {
    if (name === "*" || DEPLOY_PUBLISH_SECRETS.includes(name)) problems.push(`${file}: the workflow level reads ${name === "*" ? "every secret" : name}, which every job then holds`);
  }
  for (const [jn, job] of Object.entries(jobs || {})) {
    const names = [...secretReads(JSON.stringify(job))];
    if (job?.secrets === "inherit") names.push("*");
    const named = names.filter((n) => n === "*" || DEPLOY_PUBLISH_SECRETS.includes(n));
    if (!named.length) continue;
    reads.push(`${file}:${jn}`);
    if (envName(job) !== PROTECTED_ENVIRONMENT) problems.push(`${file}: job ${jn} reads ${named.map((n) => (n === "*" ? "every secret" : n)).join(", ")} without environment "${PROTECTED_ENVIRONMENT}"${envName(job) ? ` (it names "${envName(job)}")` : ""}`);
  }
  return { problems, reads };
}

// Controls on fixtures, so a blind reader cannot pass.
{
  const job = (body) => `on: push\njobs:\n  j:\n    runs-on: ubuntu-24.04\n${body}    steps:\n      - run: echo hi\n`;
  let r = workflowProblems(job("    env:\n      RAILWAY_API_TOKEN: ${{ secrets.RAILWAY_TOKEN }}\n"));
  ok(r.problems.length === 1 && /job j reads RAILWAY_TOKEN/.test(r.problems[0]), `control: a job reading the Railway token with no environment fails (${r.problems})`);
  r = workflowProblems(job(`    environment: "${PROTECTED_ENVIRONMENT}"\n    env:\n      RAILWAY_API_TOKEN: \${{ secrets.RAILWAY_TOKEN }}\n`));
  ok(r.problems.length === 0 && r.reads.length === 1, "control: the same job under the protected environment passes");
  r = workflowProblems(job(`    environment:\n      name: "${PROTECTED_ENVIRONMENT}"\n    env:\n      K: \${{ secrets.MCP_REGISTRY_PRIVATE_KEY }}\n`));
  ok(r.problems.length === 0, "control: the environment written as { name } passes");
  r = workflowProblems(job("    environment: spending\n    env:\n      K: ${{ secrets.MCP_REGISTRY_PRIVATE_KEY }}\n"));
  ok(r.problems.length === 1 && /names "spending"/.test(r.problems[0]), "control: another environment does not count");
  r = workflowProblems("on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: echo ${{ secrets['NPM_TOKEN'] }}\n");
  ok(r.problems.length === 1 && /NPM_TOKEN/.test(r.problems[0]), "control: a bracketed read in a step is found");
  r = workflowProblems("on: push\nenv:\n  T: ${{ secrets.RAILWAY_TOKEN }}\njobs:\n  j:\n    runs-on: x\n    environment: \"agent402 / production\"\n    steps:\n      - run: echo\n");
  ok(r.problems.length === 1 && /workflow level/.test(r.problems[0]), "control: a workflow-level env read fails whatever the jobs declare");
  r = workflowProblems("on: push\njobs:\n  j:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n");
  ok(r.problems.length === 1 && /every secret/.test(r.problems[0]), "control: secrets: inherit outside the environment fails");
  r = workflowProblems("on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: echo '${{ toJSON(secrets) }}'\n");
  ok(r.problems.length === 1, "control: toJSON(secrets) outside the environment fails");
  r = workflowProblems(job("    env:\n      BURNER_KEY: ${{ secrets.BURNER_KEY }}\n      T: ${{ secrets.GITHUB_TOKEN }}\n"));
  ok(r.problems.length === 0 && r.reads.length === 0, "control: a canary or test key and the job token stay repository-wide");
}

// Every workflow in the repository.
{
  const dir = join(ROOT, ".github", "workflows");
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  const all = [], reads = [];
  for (const f of files) {
    const r = workflowProblems(readFileSync(join(dir, f), "utf8"), f);
    pushAll(all, r.problems); pushAll(reads, r.reads);
  }
  for (const p of all) ok(false, p);
  if (!all.length) ok(true, `every job that reads a deploy or publish secret runs under "${PROTECTED_ENVIRONMENT}" (${reads.length} job(s): ${reads.join(", ")})`);
  // A live control: the known readers are found, so a reader that went blind fails.
  for (const want of ["deploy.yml:deploy", "deploy.yml:probe", "deploy.yml:publish", "deploy.yml:publish-registry", "disk-snapshots.yml:read", "rail-selfheal.yml:heal", "x-bearer-sync.yml:sync"]) {
    ok(reads.includes(want), `the scan finds ${want} as a reader of a deploy or publish secret`);
  }
}

// The probe job reads a deploy secret under the production environment, which
// admits main only: its own condition names main, so a [probe] marker on the
// dev branch skips it instead of starting a job the environment refuses.
{
  const text = readFileSync(join(ROOT, ".github", "workflows", "deploy.yml"), "utf8");
  const probeIf = (/\n  probe:\n(?:    .*\n)*?    if: (.*)\n/.exec(text) || [])[1] || "";
  ok(/^\(.*\) && github\.ref == 'refs\/heads\/main'$/.test(probeIf), `deploy.yml probe runs only on main (if: ${probeIf})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
