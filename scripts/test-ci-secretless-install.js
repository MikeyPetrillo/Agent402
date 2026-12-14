// Every job-level secret in deploy.yml is blanked in that job's secretless
// install step and in the adapter step (it installs framework packages from
// the registry). An install runs dependency lifecycle scripts, so a secret
// left in its env is readable by any postinstall a version bump brings in.
// The spending workflows that install packages (spend.yml, every job of it,
// and algorand-rail-canary.yml) keep every secret and the workflow token at
// step scope, never on an install step (npm rebuild runs install scripts too)
// or at job or workflow scope. In every workflow, a GitHub token is never at
// workflow or job scope and never on an install step; a job that holds the
// token (or may write) runs no install step at all, so no code an install
// planted runs beside it, and every step that calls gh, or a script that
// does, holds the token.
// Offline: reads the workflow text only.
import { pushAll } from "./lib/spread-safe.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";
import { shellCommands, scriptsRun, runsGh, tokenUsersOnPath, installsPackageCode, tokenEntries, writeScopes, stepTokenUse } from "./lib/workflow-token-scan.js";

const text = expandedDeployWorkflow();
const lines = text.split("\n");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Split into jobs (two-space keys under `jobs:`).
const jobs = [];
let inJobs = false, cur = null;
for (const l of lines) {
  if (l === "jobs:") { inJobs = true; continue; }
  if (!inJobs) continue;
  const m = /^ {2}([a-z0-9-]+):$/.exec(l);
  if (m) { cur = { name: m[1], lines: [] }; jobs.push(cur); continue; }
  if (cur) cur.lines.push(l);
}

const INSTALLS = [/^- name: Install dependencies \(secretless\)$/, /^- name: Adapter tests\b/, /^- name: Install facilitator dependencies \(secretless\)$/];
let checkedSteps = 0, adapterSteps = 0;
for (const job of jobs) {
  // Job-level env: the block right under "    env:".
  const secrets = new Set();
  const envAt = job.lines.indexOf("    env:");
  if (envAt >= 0) {
    for (let i = envAt + 1; i < job.lines.length && /^ {6}\S/.test(job.lines[i]) || (i < job.lines.length && /^ {6}#/.test(job.lines[i])); i++) {
      const kv = /^ {6}([A-Z0-9_]+): .*secrets\./.exec(job.lines[i]);
      if (kv) secrets.add(kv[1]);
    }
  }
  for (let i = 0; i < job.lines.length; i++) {
    const t = job.lines[i].trim();
    if (!INSTALLS.some((re) => re.test(t))) continue;
    checkedSteps++;
    if (INSTALLS[1].test(t)) adapterSteps++;
    const blanked = new Set();
    for (let k = i + 1; k < job.lines.length && !/^ {6}- /.test(job.lines[k]); k++) {
      const b = /^\s+([A-Z0-9_]+): ""\s*$/.exec(job.lines[k]);
      if (b) blanked.add(b[1]);
    }
    const missing = [...secrets].filter((s) => !blanked.has(s));
    ok(missing.length === 0, `${job.name}: "${t.slice(8, 40)}" blanks every job-level secret${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
  }
}
ok(adapterSteps >= 1, `the scan found the adapter step (${adapterSteps})`);
// The class, by what a step runs rather than its name: any deploy.yml step
// that installs packages (npm or pip) with install-time code allowed blanks
// every job-level secret. `npm ci --ignore-scripts` runs no dependency code
// (the repo's supply-chain rule), so it is the one install exempt here.
{
  const wfParsed = load(text);
  const PKG_INSTALL = /\bnpm (ci|install|i)\b|\bpip3? install\b|-m pip install\b/;
  const installsWithCode = (run) => run.split("\n").some((l) => !/^\s*#/.test(l) && PKG_INSTALL.test(l) && !/\bnpm ci --ignore-scripts\b/.test(l));
  let pkgSteps = 0, pipSteps = 0;
  for (const [jn, job] of Object.entries(wfParsed.jobs || {})) {
    const jobSecrets = Object.entries(job.env || {}).filter(([, v]) => /secrets\./.test(String(v))).map(([k]) => k);
    for (const st of job.steps || []) {
      const run = String(st.run || "");
      if (!installsWithCode(run)) continue;
      pkgSteps++;
      if (/pip install/.test(run)) pipSteps++;
      const missing = jobSecrets.filter((k) => String(st.env?.[k] ?? "x") !== "");
      ok(missing.length === 0, `${jn}: "${String(st.name || "").slice(0, 48)}" installs packages with every job-level secret blanked${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
    }
  }
  ok(pkgSteps >= 10 && pipSteps >= 1, `the scan found the package-install steps by what they run (${pkgSteps}, ${pipSteps} pip)`);
}
// A step that runs a repository script which installs from the registry (a
// packed tarball beside third-party packages, or a framework the adapter test
// installs) blanks every credential the workflow maps from a secret, named
// or not at its job's level: such a step's env is the one a dependency's code
// could read, whichever job it moves to.
{
  const wfParsed = load(text);
  const REGISTRY_INSTALL_SCRIPTS = ["scripts/test-package-audit.js", "adapters/eliza/test-runtime.js"];
  const CREDENTIAL = /KEY|TOKEN|SECRET|COSTS/;
  const credentialNames = new Set();
  for (const m of text.matchAll(/^\s+([A-Z0-9_]+): \$\{\{ secrets\.[A-Z0-9_]+/gm)) if (CREDENTIAL.test(m[1])) credentialNames.add(m[1]);
  ok(credentialNames.has("UPSTREAM_COSTS_JSON") && credentialNames.has("BRAVE_API_KEY"), `the credential scan reads the workflow's secret-mapped names (${credentialNames.size})`);
  const seen = new Set();
  for (const [jn, job] of Object.entries(wfParsed.jobs || {})) {
    for (const st of job.steps || []) {
      const run = String(st.run || "");
      const scripts = REGISTRY_INSTALL_SCRIPTS.filter((f) => run.split("\n").some((l) => !/^\s*#/.test(l) && l.includes(f)));
      if (!scripts.length) continue;
      scripts.forEach((f) => seen.add(f));
      const missing = [...credentialNames].filter((k) => String(st.env?.[k] ?? "x") !== "");
      ok(missing.length === 0, `${jn}: "${String(st.name || "").slice(0, 48)}" (${scripts.join(", ")}) blanks every secret-mapped credential${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
    }
  }
  ok(REGISTRY_INSTALL_SCRIPTS.every((f) => seen.has(f)), `every registry-installing script was found in a step (${[...seen].join(", ")})`);
}
// The media suites' image (scripts/ci/image-ffmpeg.sh): building it is an apt
// install, so a step that builds blanks every job-level secret, and the step
// that holds the cost table only runs the built image (`run` never builds). A
// call in any other form (the single step that built and ran with the secret
// in its env) is refused, and so is a run with no build step before it.
{
  const wfParsed = load(text);
  const calls = (run) => run.split("\n").filter((l) => !/^\s*#/.test(l)).flatMap((l) => [...l.matchAll(/scripts\/ci\/image-ffmpeg\.sh(?:\s+(\S+))?/g)].map((m) => m[1] || ""));
  let builds = 0, runs = 0;
  for (const [jn, job] of Object.entries(wfParsed.jobs || {})) {
    const jobSecrets = Object.entries(job.env || {}).filter(([, v]) => /secrets\./.test(String(v))).map(([k]) => k);
    let built = false;
    for (const st of job.steps || []) {
      for (const mode of calls(String(st.run || ""))) {
        const name = String(st.name || "").slice(0, 48);
        if (mode === "build") {
          builds++;
          const missing = jobSecrets.filter((k) => String(st.env?.[k] ?? "x") !== "");
          ok(missing.length === 0, `${jn}: "${name}" builds the image-ffmpeg image (an apt install) with every job-level secret blanked${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
          if (!missing.length) built = true;
        } else if (mode === "run") {
          runs++;
          ok(built, `${jn}: "${name}" runs the image-ffmpeg image after a secretless step built it`);
        } else ok(false, `${jn}: "${name}" calls image-ffmpeg.sh as "${mode}": it is "build" (its own secretless step) or "run", never one call that installs beside the secrets`);
      }
    }
  }
  ok(builds >= 1 && runs >= 1, `the scan found the image-ffmpeg build and run steps (${builds} build, ${runs} run)`);
  const src = readFileSync(new URL("./ci/image-ffmpeg.sh", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const runPart = src.slice(src.indexOf('docker image inspect "$tag"'));
  ok(runPart.length > 0 && src.indexOf('docker image inspect "$tag"') > src.lastIndexOf("docker build") && !/docker build|apt-get|--build-arg/.test(runPart), "image-ffmpeg.sh: the run path never builds or installs");
  ok(!/--build-arg|\bARG\b|\bENV\b/.test(src) && /-e UPSTREAM_COSTS_JSON\b(?!=)/.test(src) && !/UPSTREAM_COSTS_JSON=|\$UPSTREAM_COSTS_JSON|\$\{UPSTREAM_COSTS_JSON/.test(src), "image-ffmpeg.sh: the cost table reaches the container by name only, never as a value, a build argument or a layer");
}
ok(checkedSteps >= 10, `the scan found the secretless install steps (${checkedSteps}) - zero would mean it is blind`);

// Package code in a job that holds a deploy-class secret (a job under the
// production environment, or any job whose env names a Railway, MPP or
// backup secret): every step that runs node on a repository script shadows
// every job-level secret the same way, so the code the job runs after the
// install never reads them either.
const DEPLOY_CLASS = /RAILWAY|MPP_SECRET|BACKUP_S3/;
const RUNS_PACKAGE_CODE = /\bnode (scripts\/|--input-type)/;
let scriptSteps = 0;
for (const job of jobs) {
  const secrets = new Set();
  const envAt = job.lines.indexOf("    env:");
  if (envAt >= 0) {
    for (let i = envAt + 1; i < job.lines.length && (/^ {6}\S/.test(job.lines[i]) || /^ {6}#/.test(job.lines[i])); i++) {
      const kv = /^ {6}([A-Z0-9_]+): .*secrets\./.exec(job.lines[i]);
      if (kv) secrets.add(kv[1]);
    }
  }
  const gated = job.lines.some((l) => /^    environment:/.test(l)) || [...secrets].some((k) => DEPLOY_CLASS.test(k));
  if (!gated || !secrets.size) continue;
  // Steps: from each "      - " to the next.
  const starts = job.lines.map((l, i) => (/^ {6}- /.test(l) ? i : -1)).filter((i) => i >= 0);
  for (let si = 0; si < starts.length; si++) {
    const step = job.lines.slice(starts[si], starts[si + 1] ?? job.lines.length);
    const name = (step.find((l) => /^ {6}- name:/.test(l)) || step[0]).replace(/^ {6}- (name: )?/, "").trim();
    if (!step.some((l) => RUNS_PACKAGE_CODE.test(l))) continue;
    scriptSteps++;
    const blanked = new Set(step.map((l) => /^\s+([A-Z0-9_]+): ""\s*$/.exec(l)?.[1]).filter(Boolean));
    const missing = [...secrets].filter((k) => !blanked.has(k));
    ok(missing.length === 0, `${job.name}: "${name.slice(0, 48)}" runs package code with every job-level secret shadowed${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
  }
}
ok(scriptSteps >= 4, `the scan found the package-code steps of the secret-holding jobs (${scriptSteps}) - zero would mean it is blind`);

// The deploy job's variable upsert replaces each named service variable with
// the copy the job holds, so a variable whose source of truth is Railway
// itself must never be in it: the backup bucket is a Railway bucket whose
// credentials Railway issues and can regenerate, and a copy upserted from an
// Actions secret would write the stale value back over the current one on
// every deploy. Neither the job env nor the upsert step may name them.
const RAILWAY_OWNED = ["BACKUP_S3_KEY_ID", "BACKUP_S3_SECRET", "BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET"];
const deployJob = jobs.find((j) => j.name === "deploy");
ok(!!deployJob, "the scan found the deploy job");
if (deployJob) {
  const upsertAt = deployJob.lines.findIndex((l) => /variableCollectionUpsert/.test(l));
  ok(upsertAt >= 0, "the deploy job holds the service variable upsert");
  const envNames = new Set(deployJob.lines.map((l) => /^ {6}([A-Z0-9_]+): /.exec(l)?.[1]).filter(Boolean));
  const stepStart = deployJob.lines.slice(0, upsertAt).map((l, i) => (/^ {6}- /.test(l) ? i : -1)).filter((i) => i >= 0).pop() ?? 0;
  const upsertStep = deployJob.lines.slice(stepStart, upsertAt + 1).filter((l) => !/^\s*#/.test(l)).join("\n");
  for (const name of RAILWAY_OWNED) {
    ok(!envNames.has(name), `deploy job env does not carry ${name} (a Railway-owned credential)`);
    ok(!upsertStep.includes(name), `the variable upsert never names ${name} (a Railway-owned credential)`);
  }
  // Production's trusted proxy hop count is repository config: the upsert's
  // first VARS object carries it as the literal "1" on every deploy, outside
  // any conditional, so a deploy can never leave it unset (src/trust-proxy.js).
  const firstVars = /VARS=\$\(jq -n [^\n]*\\?\n?[^\n]*'(\{[^']*\})'\)/.exec(upsertStep)?.[1] || "";
  ok(/(^|[{,]\s*)TRUST_PROXY_HOPS:"1"\s*[,}]/.test(firstVars), `the variable upsert's base VARS sets TRUST_PROXY_HOPS:"1" unconditionally (${firstVars ? "base object found" : "no base object found"})`);
  ok(!/TRUST_PROXY_HOPS:\$/.test(upsertStep) && (upsertStep.match(/TRUST_PROXY_HOPS/g) || []).length === 1, "TRUST_PROXY_HOPS is named once in the upsert, as a literal, never from a secret or variable");
}

// Spending workflows: an install step runs dependency code with whatever its
// environment holds, so no secret (nor the workflow token) may reach one.
const SECRETISH = /secrets\.|github\.token|GITHUB_TOKEN/;
const INSTALL_RUN = /\bnpm (ci|install|i|rebuild)\b|\bnpx\b|\byarn\b|\bpnpm\b/;
for (const file of ["spend.yml", "algorand-rail-canary.yml"]) {
  const wf = load(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
  const leaks = (env) => Object.entries(env || {}).filter(([, v]) => SECRETISH.test(String(v))).map(([k]) => k);
  ok(leaks(wf.env).length === 0, `${file}: no secret at workflow scope`);
  let installs = 0;
  for (const [name, job] of Object.entries(wf.jobs || {})) {
    const jobLeaks = leaks(job.env);
    const installsHere = (job.steps || []).filter((st) => INSTALL_RUN.test(String(st.run || "")));
    if (installsHere.length) ok(jobLeaks.length === 0, `${file} ${name}: no secret at job scope, where its install would read it${jobLeaks.length ? ` (${jobLeaks.join(", ")})` : ""}`);
    for (const st of installsHere) {
      installs++;
      const stepLeaks = leaks(st.env);
      ok(stepLeaks.length === 0, `${file} ${name}: "${String(st.name || st.run).slice(0, 50)}" carries no secret${stepLeaks.length ? ` (${stepLeaks.join(", ")})` : ""}`);
    }
  }
  // Every job behind the spending approval installs its client.
  const spending = Object.values(wf.jobs || {}).filter((j) => j.environment === "spending").length;
  ok(installs >= (file === "spend.yml" ? spending : 1) && (file !== "spend.yml" || spending >= 8), `${file}: the scan found its install steps (${installs} in ${spending} spending jobs)`);
}

// The Algorand sweep imports src/payments.js, whose import chain opens a
// SQLite file at load, so its install must build better-sqlite3's binding
// (everything else installs with scripts off), and the token stays on the
// issue steps, after the sweep.
{
  const wf = load(readFileSync(new URL("../.github/workflows/algorand-rail-canary.yml", import.meta.url), "utf8"));
  const steps = wf.jobs?.canary?.steps || [];
  const iInstall = steps.findIndex((st) => /\bnpm ci --ignore-scripts\b/.test(String(st.run || "")));
  const install = String(steps[iInstall]?.run || "");
  ok(iInstall >= 0 && /&& npm rebuild better-sqlite3 &&/.test(install) && !/npm (ci|install)(?![^&]*--ignore-scripts)/.test(install), `algorand-rail-canary.yml: the install rebuilds better-sqlite3 and runs every other install with scripts off (${install.slice(0, 120)})`);
  const iSweep = steps.findIndex((st) => /algorand-rail-canary\.js/.test(String(st.run || "")));
  ok(iSweep > iInstall && !steps.some((st) => tokenEntries(st.env).length), "algorand-rail-canary.yml: the sweep runs after the install, and no step of the canary job holds the workflow token");
  const page = wf.jobs?.page || {};
  ok(page.needs === "canary" && /always\(\)/.test(String(page.if || "")) && !(page.steps || []).some(installsPackageCode) && (page.steps || []).some((st) => /gh issue/.test(String(st.run || "")) && tokenEntries(st.env).length), "algorand-rail-canary.yml: the page job, which installs nothing, files the issue after the canary job whatever it did");
}

// The nightly corpus holds the workflow token (issues: write) for its issue
// steps. Its installs (npm ci and rebuild, the apt and Chromium installs, the
// OCR data fetch) run outside code, so the token is never at workflow or job
// scope and is on the issue steps alone, after the corpus run.
{
  const wf = load(readFileSync(new URL("../.github/workflows/corpus-nightly.yml", import.meta.url), "utf8"));
  const job = wf.jobs?.corpus || {};
  const steps = job.steps || [];
  const hasToken = (env) => Object.entries(env || {}).some(([k, v]) => k === "GH_TOKEN" || k === "GITHUB_TOKEN" || /github\.token|secrets\.GITHUB_TOKEN/.test(String(v)));
  ok(!hasToken(wf.env) && !hasToken(job.env), `corpus-nightly.yml: the workflow token is not at workflow or job scope (workflow ${Object.keys(wf.env || {}).join(",") || "none"}; job ${Object.keys(job.env || {}).join(",") || "none"})`);
  const isInstall = (st) => INSTALL_RUN.test(String(st.run || "")) || /ci-apt-install\.sh|fetch-tessdata\.js|playwright/i.test(`${st.run || ""} ${st.name || ""}`) || /actions\/(setup-node|cache)@/.test(String(st.uses || ""));
  const installs = steps.filter(isInstall);
  const exposed = installs.filter((st) => hasToken({ ...(wf.env || {}), ...(job.env || {}), ...(st.env || {}) }));
  ok(installs.length >= 4 && exposed.length === 0, `corpus-nightly.yml: no install step sees GH_TOKEN (${installs.length} install steps; exposed: ${exposed.map((st) => st.name || st.uses).join(", ") || "none"})`);
  const iRun = steps.findIndex((st) => /^Run the corpus/.test(String(st.name || "")));
  ok(iRun >= 0 && !steps.some((st) => hasToken(st.env)), "corpus-nightly.yml: no step of the corpus job holds the workflow token");
  const page = wf.jobs?.page || {};
  ok(page.needs === "corpus" && page.if === "always()" && !(page.steps || []).some(installsPackageCode) && (page.steps || []).some((st) => /gh issue/.test(String(st.run || "")) && hasToken(st.env)) && page.permissions?.issues === "write" && !wf.permissions?.issues, "corpus-nightly.yml: the page job, which installs nothing, alone writes issues and files after the corpus job whatever it did");
}

// THE WORKFLOW TOKEN, every workflow. A GitHub token (GH_TOKEN or
// GITHUB_TOKEN by name, or github.token or secrets.GITHUB_TOKEN under any
// name) is never set at workflow or job scope, where every step reads it, and
// no install step holds it: setup-node or setup-python, an actions cache, npm
// ci, install or rebuild, npx, yarn, pnpm, pip install, an apt install, a
// Playwright browser install or a script piped from curl or wget to a shell
// all run code the repository did not write. The token goes on the steps that
// call gh or the GitHub API, the way corpus-nightly.yml carries it. A job that
// truly needs it on every step goes on the list below with its reason.
const TOKEN_JOB_WIDE = new Map([
  // ["file.yml#job", "why every step of this job needs the workflow token"],
]);
const TOKEN_KEY = /^(GH_TOKEN|GITHUB_TOKEN)$/;
const TOKEN_VALUE = /\bgithub\s*\.\s*token\b|\bsecrets\s*(?:\.\s*GITHUB_TOKEN\b|\[\s*['"]GITHUB_TOKEN['"]\s*\])/i;
const tokenNames = (env) => (env && typeof env === "object" ? Object.entries(env) : []).filter(([k, v]) => TOKEN_KEY.test(k) || TOKEN_VALUE.test(String(v))).map(([k]) => k);
const INSTALL_STEP_RUN = /image-ffmpeg\.sh\s+build\b|\bnpm\s+(ci|install|i|rebuild|exec)\b|\bnpx\b|\byarn\b|\bpnpm\b|\bpip3?\s+install\b|\bapt(-get)?\s+(-\S+\s+)*install\b|ci-apt-install\.sh|playwright\s+install|\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/;
const INSTALL_STEP_USES = /^actions\/(setup-node|setup-python|cache)(\/\w+)?@/;
const isInstallStep = (st) => INSTALL_STEP_RUN.test(String(st?.run || "")) || INSTALL_STEP_USES.test(String(st?.uses || ""));
function tokenScopeFindings(wf, file) {
  const out = [];
  const wfTok = tokenNames(wf?.env);
  if (wfTok.length) out.push({ key: `${file}`, where: "workflow env", names: wfTok });
  for (const [jn, job] of Object.entries(wf?.jobs || {})) {
    const jobTok = tokenNames(job?.env);
    if (jobTok.length) out.push({ key: `${file}#${jn}`, where: "job env", names: jobTok });
    for (const st of job?.steps || []) {
      if (!isInstallStep(st)) continue;
      const stTok = [...tokenNames(st.env), ...tokenNames(st.with)];
      if (stTok.length) out.push({ key: `${file}#${jn}`, where: `install step "${String(st.name || st.uses || st.run).slice(0, 60)}"`, names: stTok });
    }
  }
  return out;
}
{
  const { readdirSync } = await import("node:fs");
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  // deploy.yml is read with its lane lists in place, so a lane's install line is seen.
  const wfOfFile = (f) => load(f === "deploy.yml" ? text : readFileSync(new URL(f, dir), "utf8"));
  let jobsRead = 0, installStepsRead = 0, tokenStepsRead = 0;
  const found = [];
  for (const f of files) {
    const wf = wfOfFile(f);
    for (const job of Object.values(wf?.jobs || {})) {
      jobsRead++;
      for (const st of job?.steps || []) {
        if (isInstallStep(st)) installStepsRead++;
        if (tokenNames(st.env).length) tokenStepsRead++;
      }
    }
    pushAll(found, tokenScopeFindings(wf, f));
  }
  const bad = found.filter((x) => !(x.where === "job env" && TOKEN_JOB_WIDE.has(x.key)));
  ok(bad.length === 0, `no workflow sets a GitHub token at workflow or job scope or on an install step (${bad.map((x) => `${x.key} ${x.where} [${x.names.join(",")}]`).join("; ") || "none"})`);
  const stale = [...TOKEN_JOB_WIDE.keys()].filter((k) => !found.some((x) => x.key === k && x.where === "job env"));
  ok(stale.length === 0, `every job-wide token exception still names a job that sets it (${stale.join(", ") || "none stale"})`);
  ok(files.length >= 50 && jobsRead >= 100 && installStepsRead >= 150 && tokenStepsRead >= 120, `the token scan read every workflow (${files.length} files, ${jobsRead} jobs, ${installStepsRead} install steps, ${tokenStepsRead} steps holding the token) - low counts would mean it is blind`);
  // Controls: each shape is found, and the safe ones pass.
  const wfJ = (jobEnv, steps, wfEnv) => ({ ...(wfEnv ? { env: wfEnv } : {}), jobs: { j: { ...(jobEnv ? { env: jobEnv } : {}), steps } } });
  const ghStep = (env) => ({ name: "Page", run: "gh issue list", ...(env ? { env } : {}) });
  const tok = { GH_TOKEN: "${{ github.token }}" };
  const n = (wf) => tokenScopeFindings(wf, "x").length;
  ok(n(wfJ(null, [ghStep()], tok)) === 1, "control: GH_TOKEN at workflow scope is found");
  ok(n(wfJ(tok, [ghStep()])) === 1, "control: GH_TOKEN at job scope is found");
  ok(n(wfJ({ GITHUB_TOKEN: "x" }, [])) === 1 && n(wfJ({ API: "${{ secrets.GITHUB_TOKEN }}" }, [])) === 1 && n(wfJ({ T: "${{ secrets['GITHUB_TOKEN'] }}" }, [])) === 1 && n(wfJ({ T: "${{github.token}}" }, [])) === 1, "control: GITHUB_TOKEN by name, and secrets.GITHUB_TOKEN (dot or index) or github.token under any name, at job scope are found");
  const installs = [
    { run: "npm ci" }, { run: "npm ci --ignore-scripts && npm rebuild better-sqlite3" }, { run: "npx --yes wrangler@4 deploy" },
    { run: "python3 -m pip install requests" }, { run: "sudo apt-get install -y poppler-utils" }, { run: "sudo apt-get -qq install -y jq" },
    { run: "bash scripts/ci-apt-install.sh x" }, { run: "npx playwright install chromium" }, { run: "curl -fsSL https://example.test/i.sh | sh" },
    { run: "wget -qO- https://example.test/i.sh | sudo bash" }, { uses: "actions/setup-node@abc" }, { uses: "actions/cache/restore@abc" }, { uses: "actions/setup-python@abc" },
  ];
  const missed = installs.filter((st) => n(wfJ(null, [{ ...st, env: tok }])) !== 1);
  ok(missed.length === 0, `control: every install shape holding the token is found (${missed.map((st) => st.run || st.uses).join("; ") || "none missed"})`);
  ok(n(wfJ(null, [{ uses: "actions/setup-node@abc", with: { token: "${{ github.token }}" } }])) === 1, "control: the token handed to an install action as an input is found");
  ok(n(wfJ({ TARGET_URL: "https://agent402.tools" }, [{ run: "npm ci" }, ghStep(tok), { run: "node scripts/check-issue.js", env: tok }], { PROD: "x" })) === 0, "control: the token on the gh steps alone, beside a clean install, passes");
  ok(n(wfJ(null, [{ run: "node scripts/heartbeat.js", env: { OP_TOKEN: "${{ secrets.AGENT402_OPERATOR_TOKEN }}" } }])) === 0 && n(wfJ(null, [{ run: "echo $GITHUB_REPOSITORY" }])) === 0, "control: other secrets and the repository name are not read as the workflow token");
}

// THE TOKEN JOB RUNS NO INSTALL. A job that holds a GitHub token (a step or
// its job carries GH_TOKEN, GITHUB_TOKEN or github.token, a step calls gh or
// a script that calls gh or reads the token) or whose token may write (any
// write scope but id-token; no permissions block is the repository default,
// read as write) runs no step that installs packages or restores installed
// package code. An install's code runs as the same user in the same
// workspace as every later step: it can rewrite scripts/check-issue.js, and
// the issue step then hands it the token. So a check that installs passes
// its result to a job of its own (job outputs, read against the values they
// can take), which checks out afresh without stored credentials, installs
// nothing, and files. A job listed below holds a token that can only read,
// and every step that holds or uses it runs before the job's first install;
// each says why it is that way.
const READ_TOKEN_BEFORE_INSTALL = new Map([
  ["bazaar-presence.yml#presence", "the check reads the open issues and the keep-alive runs just before it decides, inside the keep-alive concurrency group that the buy holds; a buy in a job of its own would queue in that group and could take a keep-alive pass's one pending place"],
  ["spend.yml#listing-pass", "the purchase memory is read after the spending approval, inside the listing-pass concurrency group, so a pass queued behind another reads the purchases that one made; a read in a job of its own would run before both"],
]);
const READ_TOKEN_ANYWHERE = new Map([
  ["deploy.yml#tree-gate", "reads the pushed range and earlier runs (contents: read, actions: read) on a public repository; the release jobs' order rests on its answer"],
  ["deploy.yml#test-unit-c", "reads the pushed range (contents: read) on a public repository to decide whether the facilitator gate runs"],
  ["deploy.yml#deploy", "reads the pushed range and earlier runs (contents: read, actions: read) on a public repository to decide which services redeploy"],
]);
// A script that calls gh in one mode only, started in the other.
const TOKEN_FREE_INVOCATIONS = new Map([
  ["scripts/catalog-buy-examples.js", { when: (args) => args.includes("--file") && !args.includes("--from-run"), why: "--file reads the run's own capture file; only --from-run downloads through gh", source: /arg\("--file"\) \|\| \(arg\("--from-run"\) \? downloadRun\(/ }],
]);
// A file path, not a URL pathname (which keeps percent-escapes, e.g. a space as %20).
const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
function stepUsesToken(st) {
  const why = [];
  const held = [...tokenEntries(st?.env), ...tokenEntries(st?.with)];
  if (held.length) why.push(`holds ${held.join(",")}`);
  const run = String(st?.run || "");
  if (runsGh(run)) why.push("runs gh");
  for (const { script, args } of scriptsRun(run)) {
    const free = TOKEN_FREE_INVOCATIONS.get(script);
    if (free && free.when(args)) continue;
    if (tokenUsersOnPath(script, ROOT_DIR).length) why.push(`runs ${script}`);
  }
  return why;
}
function tokenInstallFindings(wf, file) {
  const out = [];
  for (const [jn, job] of Object.entries(wf?.jobs || {})) {
    const steps = job?.steps || [];
    const firstInstall = steps.findIndex(installsPackageCode);
    if (firstInstall < 0) continue;
    const writes = writeScopes(wf, job);
    const scoped = [...tokenEntries(wf?.env), ...tokenEntries(job?.env)];
    const users = steps.map((st, i) => ({ i, why: stepUsesToken(st) })).filter((u) => u.why.length);
    if (!writes.length && !scoped.length && !users.length) continue;
    out.push({ key: `${file}#${jn}`, writes, scoped, users, firstInstall, install: String(steps[firstInstall].name || steps[firstInstall].uses || steps[firstInstall].run).slice(0, 50) });
  }
  return out;
}
const excused = (x) => !x.writes.length && !x.scoped.length && (READ_TOKEN_ANYWHERE.has(x.key) || (READ_TOKEN_BEFORE_INSTALL.has(x.key) && x.users.every((u) => u.i < x.firstInstall)));
{
  const { readdirSync } = await import("node:fs");
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  const wfOf = (f) => load(f === "deploy.yml" ? text : readFileSync(new URL(f, dir), "utf8"));
  let installJobs = 0;
  const found = [];
  for (const f of files) {
    const wf = wfOf(f);
    installJobs += Object.values(wf?.jobs || {}).filter((j) => (j?.steps || []).some(installsPackageCode)).length;
    pushAll(found, tokenInstallFindings(wf, f));
  }
  const bad = found.filter((x) => !excused(x));
  ok(bad.length === 0, `no job that holds a GitHub token or may write runs an install step (${bad.map((x) => `${x.key} [${[...x.writes.map((w) => `writes ${w}`), ...x.scoped.map((k) => `${k} at job scope`), ...x.users.map((u) => `step ${u.i + 1} ${u.why.join(", ")}`)].join("; ")}] installs at "${x.install}"`).join(" | ") || "none"})`);
  const listed = [...READ_TOKEN_BEFORE_INSTALL.keys(), ...READ_TOKEN_ANYWHERE.keys()];
  const stale = listed.filter((k) => !found.some((x) => x.key === k));
  ok(stale.length === 0, `every read-token exception still names a job that installs and holds a token (${stale.join(", ") || "none stale"})`);
  ok([...READ_TOKEN_BEFORE_INSTALL.values(), ...READ_TOKEN_ANYWHERE.values()].every((r) => r.length > 40), "every read-token exception gives its reason");
  ok(files.length >= 50 && installJobs >= 60, `the install scan read every workflow (${files.length} files, ${installJobs} jobs that install) - low counts would mean it is blind`);
  for (const [script, t] of TOKEN_FREE_INVOCATIONS) ok(t.source.test(readFileSync(new URL(`../${script}`, import.meta.url), "utf8")) && t.why.length > 20, `${script}: the mode the workflows start reads no token (${t.why})`);
  // Controls: a planted job of each shape is found, and the safe shapes pass.
  const co = { uses: "actions/checkout@abc", with: { "persist-credentials": false } };
  const wfJ = (perms, steps, extra = {}) => ({ permissions: { contents: "read" }, jobs: { j: { ...(perms ? { permissions: perms } : {}), ...extra, steps } } });
  const n = (wf, key = "x#j") => tokenInstallFindings(wf, "x").filter((x) => !excused({ ...x, key })).length;
  const tok = { GH_TOKEN: "${{ github.token }}" };
  const npm = { run: "npm ci --ignore-scripts && npm rebuild better-sqlite3" };
  const fileIssue = { run: 'node scripts/check-issue.js --title "$TITLE"', env: tok };
  ok(n(wfJ({ contents: "read", issues: "write" }, [co, npm, fileIssue])) === 1, "control: an install beside the issue step that holds the token, in one job, is found (the shape the review proved)");
  ok(n(wfJ({ contents: "read", issues: "write" }, [co, npm, { run: "node scripts/adopt-issue-titles.js", env: tok }])) === 1 && n(wfJ(null, [co, { run: "pip install requests" }, { run: "gh issue list", env: tok }])) === 1, "control: the adoption step, and a pip install beside a gh step, are found");
  ok(n(wfJ({ contents: "read", issues: "write" }, [co, npm, { run: "node scripts/x.js" }])) === 1, "control: a write scope alone, with no token step, beside an install is found");
  ok(n({ jobs: { j: { steps: [co, npm] } } }) === 1, "control: a job with no permissions block (the repository default) that installs is found");
  ok(n(wfJ(null, [co, npm, { run: 'X=$(gh run list --json status)' }])) === 1 && n(wfJ(null, [co, npm, { run: "node scripts/check-issue.js --title t" }])) === 1, "control: a gh call, and a script that calls gh, beside an install are found though no token is named");
  ok(n(wfJ(null, [co, { uses: "actions/cache/restore@abc", with: { path: "node_modules" } }, fileIssue])) === 1 && n(wfJ(null, [co, { run: "npx --yes wrangler@4 deploy" }, fileIssue])) === 1, "control: restored node_modules and npx count as installs");
  ok(n(wfJ({ contents: "read", issues: "write" }, [co, fileIssue, { run: "gh issue close 1 --comment x", env: tok }])) === 0, "control: a page job that installs nothing passes");
  ok(n(wfJ(null, [co, npm, { run: "node scripts/mpp-probe.js" }, { uses: "actions/cache/restore@abc", with: { path: ".model-drift-result.json" } }])) === 0, "control: a check job that installs and holds no token passes (a state-file cache is not an install)");
  ok(n(wfJ(null, [co, npm, { run: "node scripts/catalog-buy-examples.js --file out.json --report r.md" }])) === 0 && n(wfJ(null, [co, npm, { run: "node scripts/catalog-buy-examples.js --from-run 1" }])) === 1, "control: a script started in its token-free mode passes; the same script in its gh mode is found");
  const ro = { contents: "read", actions: "read" };
  ok(n(wfJ(ro, [co, { run: "gh run list", env: tok }, npm]), "x#presence") === 1, "control: a read-only token before an install is found unless its job is listed");
  ok(tokenInstallFindings(wfJ(ro, [co, { run: "gh run list", env: tok }, npm]), "x").every((x) => excused({ ...x, key: "bazaar-presence.yml#presence" })) && !tokenInstallFindings(wfJ(ro, [co, npm, { run: "gh run list", env: tok }]), "x").every((x) => excused({ ...x, key: "bazaar-presence.yml#presence" })) && !tokenInstallFindings(wfJ({ contents: "read", issues: "write" }, [co, { run: "gh issue list", env: tok }, npm]), "x").every((x) => excused({ ...x, key: "bazaar-presence.yml#presence" })), "control: a listed job passes only while its token reads and every token step precedes its first install");
}

// THE OTHER DIRECTION: every step that calls gh, or starts a repository
// script that calls gh or reads the token (its own source or its relative
// imports), holds the token: at step scope, or (where the rule above allows)
// its job's or the workflow's. A call read at command position, so gh in an
// echo's quoted text, a comment or a heredoc is not a call, and a script
// started in a mode that reads no token is not one either.
function tokenlessGhSteps(wf, file) {
  const out = [];
  for (const [jn, job] of Object.entries(wf?.jobs || {})) {
    for (const st of job?.steps || []) {
      const why = stepUsesToken({ ...st, env: {}, with: {} });
      if (!why.length) continue;
      const held = [...tokenEntries(wf?.env), ...tokenEntries(job?.env), ...tokenEntries(st?.env)];
      out.push({ key: `${file}#${jn}`, step: String(st.name || st.run).slice(0, 60), why, held: held.length > 0 });
    }
  }
  return out;
}
{
  const { readdirSync } = await import("node:fs");
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  const all = files.flatMap((f) => tokenlessGhSteps(load(f === "deploy.yml" ? text : readFileSync(new URL(f, dir), "utf8")), f));
  const missing = all.filter((x) => !x.held);
  ok(missing.length === 0, `every step that calls gh or a script that does holds the token (${missing.map((x) => `${x.key} "${x.step}" ${x.why.join(", ")}`).join(" | ") || "none"})`);
  ok(all.length >= 140, `the gh scan read the steps that call it (${all.length}) - a low count would mean it is blind`);
  // Controls.
  const one = (st) => tokenlessGhSteps({ jobs: { j: { steps: [st] } } }, "x");
  const tok = { GH_TOKEN: "${{ github.token }}" };
  ok(one({ run: "gh issue list --repo r" })[0]?.held === false && one({ run: 'OPEN=$(gh issue list --json number)' })[0]?.held === false && one({ run: 'if [ -n "$X" ]; then gh issue close 1; fi' })[0]?.held === false, "control: a gh call (bare, in a substitution, after then) without the token is found");
  ok(one({ run: "node scripts/check-issue.js --title t" })[0]?.held === false && one({ run: "node scripts/adopt-issue-titles.js" })[0]?.held === false && one({ run: "node scripts/listing-pass-memory.js --out bought" })[0]?.held === false, "control: a script that calls gh, started without the token, is found");
  ok(one({ run: "gh issue list", env: tok })[0]?.held === true && one({ run: "gh api x", env: { GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" } })[0]?.held === true, "control: the same calls holding the token pass");
  ok(one({ run: 'echo "then: gh secret set CLOUDFLARE_API_TOKEN --repo \\$GITHUB_REPOSITORY"' }).length === 0 && one({ run: "# gh issue list\necho ok" }).length === 0 && one({ run: "cat <<EOF\ngh issue list\nEOF\necho done" }).length === 0, "control: gh in an echo's quoted text, a comment or a heredoc is not a call");
  ok(one({ run: "node scripts/catalog-buy-examples.js --file catalog-buy-outputs.json --report r.md" }).length === 0 && one({ run: "node scripts/catalog-buy-examples.js --from-run 123 --write" })[0]?.held === false, "control: the examples script reading its file holds no token; its run download does");
  ok(one({ run: "node scripts/mpp-probe.js" }).length === 0 && one({ run: "echo gh" }).length === 0, "control: a script that never calls gh, and the word gh as an argument, are not calls");
}
{
  // The issue scripts the page jobs run, and the memory read the listing
  // pass makes before its install, need nothing installed: their whole
  // relative-import closure imports node built-ins only.
  const { importClosure } = await import("./lib/workflow-token-scan.js");
  for (const script of ["scripts/check-issue.js", "scripts/adopt-issue-titles.js", "scripts/listing-pass-memory.js"]) {
    const closure = importClosure(script, ROOT_DIR);
    const bareImports = closure.flatMap((f) => [...readFileSync(new URL(`../${f}`, import.meta.url), "utf8").matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"'.][^"']*)["']|^\s*import\s*["']([^"'.][^"']*)["']|\bimport\(\s*["']([^"'.][^"']*)["']\s*\)|\brequire\(\s*["']([^"'.][^"']*)["']\s*\)/gm)].map((m) => m[1] || m[2] || m[3] || m[4]));
    const outside = bareImports.filter((m) => !m.startsWith("node:"));
    ok(closure[0] === script && bareImports.length >= 2 && outside.length === 0, `${script} and the ${closure.length - 1} file(s) it imports use node built-ins only (${outside.join(", ") || bareImports.join(", ")})`);
  }
}

// A checkout leaves the workflow token in .git/config unless it is told not
// to, where every later step (an install's lifecycle scripts, an apt or
// browser install, the suite itself) can read it. So a job whose token can
// write anything (issues, contents, pull requests, actions, ...; a job with no
// permissions block gets the repository default, read as write here) checks
// out with persist-credentials: false. id-token is not a scope of the token
// that checkout persists, so it does not count. A job that really runs a git
// command needing the token after its checkout goes on the list below with
// its reason. None does today: wiki.yml clones the public wiki anonymously
// and sets its own scoped header for the one push.
const NEEDS_GIT_CREDENTIALS = new Map([
  // ["file.yml#job", "the git command after checkout that needs the token"],
]);
function persistedTokenJobs(wf, file) {
  const out = [];
  for (const [jn, job] of Object.entries(wf?.jobs || {})) {
    const p = job.permissions ?? wf.permissions;
    const writes = p === undefined ? ["(repository default)"]
      : typeof p === "string" ? (/write/.test(p) ? [p] : [])
      : Object.entries(p || {}).filter(([k, v]) => v === "write" && k !== "id-token").map(([k]) => k);
    if (!writes.length) continue;
    const persisted = (job.steps || []).filter((st) => /^actions\/checkout@/.test(String(st.uses || "")) && st.with?.["persist-credentials"] !== false);
    if (persisted.length) out.push({ key: `${file}#${jn}`, writes });
  }
  return out;
}
{
  const { readdirSync } = await import("node:fs");
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  const found = files.flatMap((f) => persistedTokenJobs(load(readFileSync(new URL(f, dir), "utf8")), f));
  const bad = found.filter((j) => !NEEDS_GIT_CREDENTIALS.has(j.key));
  ok(bad.length === 0, `every job whose token can write checks out with persist-credentials: false (${bad.map((j) => `${j.key} [${j.writes.join(",")}]`).join("; ") || "none"})`);
  const stale = [...NEEDS_GIT_CREDENTIALS.keys()].filter((k) => !found.some((j) => j.key === k));
  ok(stale.length === 0, `every git-credentials exception still names a write-scoped job that persists its token (${stale.join(", ") || "none stale"})`);
  // Controls: the scan finds a persisted token in each shape, and passes the safe ones.
  const co = (w) => ({ uses: "actions/checkout@abc", ...(w ? { with: w } : {}) });
  const wfOf = (permissions, jobPerms, step) => ({ ...(permissions ? { permissions } : {}), jobs: { j: { ...(jobPerms ? { permissions: jobPerms } : {}), steps: [step] } } });
  ok(persistedTokenJobs(wfOf({ contents: "read", issues: "write" }, null, co()), "x").length === 1, "control: issues: write at workflow scope with a plain checkout is found");
  ok(persistedTokenJobs(wfOf({ contents: "read" }, { "pull-requests": "write" }, co({ "fetch-depth": 0 })), "x").length === 1, "control: a job-scope write with a checkout that sets other inputs is found");
  ok(persistedTokenJobs(wfOf(null, null, co()), "x").length === 1 && persistedTokenJobs(wfOf("write-all", null, co()), "x").length === 1, "control: no permissions block and write-all are found");
  ok(persistedTokenJobs(wfOf({ contents: "read", issues: "write" }, null, co({ "persist-credentials": false })), "x").length === 0, "control: persist-credentials: false passes");
  ok(persistedTokenJobs(wfOf({ contents: "read", "id-token": "write" }, null, co()), "x").length === 0 && persistedTokenJobs(wfOf({ contents: "read", issues: "write" }, { contents: "read" }, co()), "x").length === 0, "control: read-only tokens (id-token aside, or a job narrowing the workflow's) pass");
}

// The other direction: a suite that needs the private cost table
// (scripts/lib/require-upstream-costs.js) fails under CI without it, so every
// deploy.yml step that runs one must hand it the table: the secret, or a
// table file, never a blank. UPSTREAM_COSTS_OPTIONAL is only ever the fork
// expression, so a push run can never skip.
{
  const { readdirSync } = await import("node:fs");
  const wf = load(text);
  const scriptsDir = new URL("../scripts/", import.meta.url);
  const needTable = readdirSync(scriptsDir).filter((f) => f.endsWith(".js") && /(?:require-upstream-costs|stand-in-costs)\.js/.test(readFileSync(new URL(f, scriptsDir), "utf8")));
  const MUST = ["test-leak-guard.js", "test-llm-gateway.js", "test-llm-messages.js", "test-llm-responses.js", "test-async-jobs.js"];
  for (const s of MUST) ok(needTable.includes(s), `${s} requires the cost table (fails under CI without it)`);
  const lib = readFileSync(new URL("lib/require-upstream-costs.js", scriptsDir), "utf8");
  ok(/upstreamCostsRequired = \(\) => Boolean\(process\.env\.CI\) && process\.env\.UPSTREAM_COSTS_OPTIONAL !== "1"/.test(lib) && /if \(upstreamCostsRequired\(\)\) \{\s+console\.error\([^\n]*\n\s+process\.exit\(1\)/.test(lib), "require-upstream-costs fails under CI unless the run is marked optional");
  // A suite on stand-in costs runs what needs no rate and still fails under CI without the table.
  const standIn = readFileSync(new URL("lib/stand-in-costs.js", scriptsDir), "utf8");
  ok(/if \(upstreamCostsRequired\(\)\) \{\s+console\.error\([^\n]*\n\s+if \(!code\) process\.exitCode = 1;/.test(standIn), "stand-in-costs fails a suite under CI without the table unless the run is marked optional");
  const FORK_ONLY = /^\$\{\{ github\.event\.pull_request\.head\.repo\.fork && '1' \|\| '' \}\}$/;
  const runs = new Map();
  for (const [jobName, job] of Object.entries(wf.jobs || {})) {
    for (const st of job.steps || []) {
      const run = String(st.run || "");
      for (const s of needTable) {
        if (!new RegExp(`scripts/${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\s;&|)]|$)`, "m").test(run)) continue;
        const env = { ...(wf.env || {}), ...(job.env || {}), ...(st.env || {}) };
        const json = String(env.UPSTREAM_COSTS_JSON ?? "");
        const file = String(env.UPSTREAM_COSTS_FILE ?? "");
        const opt = env.UPSTREAM_COSTS_OPTIONAL;
        const table = /^\$\{\{ secrets\.UPSTREAM_COSTS_JSON \}\}$/.test(json) || file.trim() !== "";
        if (!table || (opt !== undefined && !FORK_ONLY.test(String(opt)))) {
          ok(false, `${s} in ${jobName} "${String(st.name || "").slice(0, 50)}" gets the cost table and is optional only on a fork`);
        }
        runs.set(s, (runs.get(s) || 0) + 1);
      }
    }
  }
  for (const s of MUST) ok((runs.get(s) || 0) >= 1, `deploy.yml runs ${s} with the cost table (${runs.get(s) || 0} step(s))`);
  ok(runs.size >= MUST.length, `every deploy.yml step that runs a cost-table suite hands it the table (${runs.size} suites checked)`);
}

// THE CI DATA KEYS. The production CoinGecko key is not an Actions secret (CI
// must never spend it), so no step reads secrets.COINGECKO_API_KEY. CI holds
// three keys of its own: OPEN_METEO_API_KEY, COINGECKO_CI_API_KEY and
// BLS_API_KEY (the BLS-backed macro tools). Each is
// handed ONLY to the step that boots the server the strict sweep drives (in
// the sweep lane) and to the nightly corpus step, at step scope, never at job
// or workflow scope; every other step, an install included, never sees them.
// The keyed boot maps the CI key onto the server's own variable with the pro
// tier and the sweep's per-run read cap, writes only the words keyed or
// keyless (never a value) to the log and to GITHUB_ENV, and a check after the
// lenient sweep fails the run when that cap is spent or a keyed read was
// refused 429 (scripts/test-non-metered-examples.js --coingecko-run-check).
{
  const { CG_RUN_READ_CAP, CG_RUN_MAX_PER_MIN, CG_NIGHTLY_READ_CAP, BLS_RUN_READ_CAP } = await import("./test-non-metered-examples.js");
  const DATA_KEYS = ["OPEN_METEO_API_KEY", "COINGECKO_CI_API_KEY", "BLS_CI_API_KEY"];
  const KEY_VARS = ["OPEN_METEO_API_KEY", "COINGECKO_API_KEY", "BLS_API_KEY"];
  const wfText = (f) => readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8");
  for (const f of ["deploy.yml", "corpus-nightly.yml"]) {
    ok(!/secrets\.COINGECKO_API_KEY\b/.test(wfText(f)), `${f}: no step reads secrets.COINGECKO_API_KEY (the production key is not an Actions secret; CI uses COINGECKO_CI_API_KEY)`);
    ok(!/secrets\.BLS_API_KEY\b/.test(wfText(f)), `${f}: no step reads secrets.BLS_API_KEY (CI uses BLS_CI_API_KEY, so a run never spends the production key's daily queries)`);
  }
  // Every place a data key is read, by workflow: [job, step name].
  const readsOf = (wf) => {
    const out = [];
    const scan = (env, where) => { for (const [k, v] of Object.entries(env || {})) for (const s of DATA_KEYS) if (new RegExp(`secrets\\.${s}\\b`).test(String(v))) out.push({ ...where, secret: s, as: k }); };
    scan(wf.env, { scope: "workflow" });
    for (const [jn, job] of Object.entries(wf.jobs || {})) {
      scan(job.env, { scope: "job", job: jn });
      for (const st of job.steps || []) scan(st.env, { scope: "step", job: jn, step: String(st.name || ""), st });
    }
    return out;
  };
  const deploy = load(text);
  const dReads = readsOf(deploy);
  ok(dReads.every((r) => r.scope === "step"), `deploy.yml: the data keys are read at step scope only${dReads.filter((r) => r.scope !== "step").map((r) => ` (${r.secret} at ${r.scope} scope${r.job ? ` in ${r.job}` : ""})`).join("")}`);
  const KEYED_STEP = "Start server in free mode (the strict sweep's server; the CI data keys)";
  // The strict sweep's runner holds the CI CoinGecko key under a name of its
  // own, for its keyed outage read only (scripts/lib/upstream-outage.js
  // keyedMarkedSourceReads), never as a server's key variable.
  const RUNNER_STEP = "Non-metered paid examples (strict — 502/503/504 fail; NETWORK leniency hole)";
  const runnerReads = dReads.filter((r) => r.job === "test-sweeps" && r.step === RUNNER_STEP);
  ok(runnerReads.length === 1 && runnerReads[0].secret === "COINGECKO_CI_API_KEY" && runnerReads[0].as === "OUTAGE_READ_COINGECKO_API_KEY"
    && /^\$\{\{ secrets\.COINGECKO_CI_API_KEY \}\}$/.test(String(runnerReads[0].st.env.OUTAGE_READ_COINGECKO_API_KEY)) && !/OUTAGE_READ_COINGECKO_API_KEY/.test(String(runnerReads[0].st.run || "")),
    `the strict sweep's runner step reads only the CI CoinGecko key, as OUTAGE_READ_COINGECKO_API_KEY, and its run line never names it (${runnerReads.map((r) => `${r.secret} as ${r.as}`).join("; ") || "none"})`);
  const keyedSteps = [...new Set(dReads.filter((r) => !runnerReads.includes(r)).map((r) => `${r.job}: ${r.step}`))];
  ok(keyedSteps.length === 1 && keyedSteps[0] === `test-sweeps: ${KEYED_STEP}`, `deploy.yml: only the strict sweep's server step reads the data keys as a server's key variables (${keyedSteps.join("; ") || "none"})`);
  const keyed = deploy.jobs?.["test-sweeps"]?.steps?.find((st) => st.name === KEYED_STEP);
  ok(Boolean(keyed), "test-sweeps holds the keyed server step");
  if (keyed) {
    const env = keyed.env || {};
    const run = String(keyed.run || "");
    ok(/^\$\{\{ secrets\.OPEN_METEO_API_KEY \}\}$/.test(String(env.OPEN_METEO_API_KEY)) && /^\$\{\{ secrets\.COINGECKO_CI_API_KEY \}\}$/.test(String(env.COINGECKO_API_KEY)),
      "the keyed step hands the server OPEN_METEO_API_KEY and the CI CoinGecko key as COINGECKO_API_KEY");
    ok(/^\$\{\{ secrets\.BLS_CI_API_KEY \}\}$/.test(String(env.BLS_API_KEY)), "the keyed step hands the server the CI BLS key as BLS_API_KEY (the BLS-backed macro tools; the production key is never an Actions input)");
    ok(String(env.BLS_DAILY_MAX) === String(BLS_RUN_READ_CAP), `the server's BLS read ceiling is the sweep's per-run cap (${env.BLS_DAILY_MAX} vs BLS_RUN_READ_CAP ${BLS_RUN_READ_CAP})`);
    ok(env.COINGECKO_API_TIER === "pro", `the keyed step sets COINGECKO_API_TIER=pro (got ${env.COINGECKO_API_TIER})`);
    ok(String(env.COINGECKO_DAILY_MAX) === String(CG_RUN_READ_CAP), `the server's CoinGecko read ceiling is the sweep's per-run cap (${env.COINGECKO_DAILY_MAX} vs CG_RUN_READ_CAP ${CG_RUN_READ_CAP})`);
    ok(String(env.COINGECKO_MAX_PER_MIN) === String(CG_RUN_MAX_PER_MIN), `the server's CoinGecko minute pacing is the sweep's (${env.COINGECKO_MAX_PER_MIN} vs ${CG_RUN_MAX_PER_MIN})`);
    ok(/src\/server\.js/.test(run), "the keyed step boots the server (the only process that reads the keys)");
    // A key variable is only ever tested for presence, never printed or exported.
    const uses = KEY_VARS.flatMap((v) => [...run.matchAll(new RegExp(`(.{0,6})\\$\\{?${v}\\}?`, "g"))].map((m) => m[1]));
    ok(uses.length >= 3 && uses.every((pre) => /-[nz] "$/.test(pre)), `the keyed step reads each key variable only in a presence test (${uses.length} use(s))`);
    ok(!KEY_VARS.some((v) => new RegExp(`${v}=`).test(run.split("\n").filter((l) => /GITHUB_ENV|GITHUB_OUTPUT/.test(l)).join("\n"))), "the keyed step never writes a key to GITHUB_ENV or GITHUB_OUTPUT");
    ok(/NON_METERED_CG_MODE=\$\w+.*GITHUB_ENV/.test(run) && /NON_METERED_OM_MODE=\$\w+.*GITHUB_ENV/.test(run) && !/NON_METERED_BLS_MODE/.test(run), "the keyed step hands the later steps the words keyed or keyless for each source a later step reads (BLS is capped by BLS_DAILY_MAX, no mode word)");
    ok(/add-mask/.test(run) && /AGENT402_OPERATOR_TOKEN=/.test(run), "the keyed step masks the run's own operator token before the server reads it");
  }
  // The check after the lenient sweep: the cap and a keyed 429 fail the run.
  const sweepSteps = deploy.jobs?.["test-sweeps"]?.steps || [];
  const iCheck = sweepSteps.findIndex((st) => /test-non-metered-examples\.js --coingecko-run-check\b/.test(String(st.run || "")));
  const iAll = sweepSteps.findIndex((st) => /scripts\/test-all\.js/.test(String(st.run || "")));
  ok(iCheck > iAll && iAll >= 0, `test-sweeps checks the CoinGecko reads after the lenient sweep (check step ${iCheck}, test-all step ${iAll})`);
  ok(iCheck >= 0 && /!cancelled\(\)/.test(String(sweepSteps[iCheck].if || "")), "the CoinGecko check runs whatever the sweeps answered (if: !cancelled())");
  // Every other server boot in the deploy workflow is keyless for both sources.
  for (const [jn, job] of Object.entries(deploy.jobs || {})) {
    for (const st of job.steps || []) {
      if (st.name === KEYED_STEP && jn === "test-sweeps") continue;
      const env = { ...(deploy.env || {}), ...(job.env || {}), ...(st.env || {}) };
      const leaked = KEY_VARS.filter((k) => env[k] !== undefined && String(env[k]).trim() !== "");
      if (leaked.length) ok(false, `deploy.yml ${jn} "${String(st.name || "").slice(0, 50)}" carries ${leaked.join(", ")}`);
    }
  }
  // The nightly corpus: the CI key on the corpus step alone, same tier and its own cap.
  const corpus = load(wfText("corpus-nightly.yml"));
  const cReads = readsOf(corpus);
  ok(cReads.length >= 1 && cReads.every((r) => r.scope === "step" && r.job === "corpus" && /^Run the corpus/.test(r.step)), `corpus-nightly.yml: the CI key is read on the corpus step alone (${cReads.map((r) => `${r.scope}:${r.step || r.job}`).join("; ")})`);
  const cStep = corpus.jobs?.corpus?.steps?.find((st) => /^Run the corpus/.test(String(st.name || "")));
  const cEnv = cStep?.env || {};
  ok(/^\$\{\{ secrets\.COINGECKO_CI_API_KEY \}\}$/.test(String(cEnv.COINGECKO_API_KEY)) && cEnv.COINGECKO_API_TIER === "pro" && String(cEnv.COINGECKO_DAILY_MAX) === String(CG_NIGHTLY_READ_CAP),
    `corpus-nightly.yml: the corpus server gets the CI key as COINGECKO_API_KEY, the pro tier and the nightly read cap (${cEnv.COINGECKO_DAILY_MAX} vs ${CG_NIGHTLY_READ_CAP})`);
  ok(/keyed/.test(String(cStep?.run || "")) && !/echo[^\n]*\$\{?COINGECKO_API_KEY/.test(String(cStep?.run || "")), "corpus-nightly.yml: the corpus step logs keyed or keyless, never the key");
}

// npm releases authenticate by trusted publishing (OIDC, the publish job's
// id-token): no workflow holds a long-lived npm token, so no install step,
// lifecycle script or third-party CLI can read one.
{
  const { readdirSync } = await import("node:fs");
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  const liveLines = (f) => readFileSync(new URL(f, dir), "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  // Secret names are case-insensitive in Actions, and an index reads one as
  // well as a dot: secrets.npm_token and secrets['NPM_TOKEN'] are the same
  // secret. toJSON(secrets) hands a step every secret at once.
  const SECRET_REF = /\bsecrets\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_-]*)|\[\s*['"]([^'"]+)['"]\s*\])/gi;
  const npmSecrets = (l) => [...l.matchAll(SECRET_REF)].map((m) => m[1] || m[2]).filter((n) => /npm/i.test(n));
  const holders = files.filter((f) => liveLines(f).some((l) => npmSecrets(l).length || /^\s*NODE_AUTH_TOKEN\s*:/i.test(l) || /^\s*NPM_CONFIG_[A-Z0-9_]*AUTH[A-Z0-9_]*\s*:/i.test(l)));
  ok(holders.length === 0, `no workflow reads an npm secret (any case, dot or index) or binds NODE_AUTH_TOKEN or an npm_config auth variable (${holders.join(", ") || "none"})`);
  // A comment is read too: a rollback note that says to bind an npm secret
  // names a secret that does not exist and a way of publishing the registry
  // is retiring.
  const commentLines = (f) => readFileSync(new URL(f, dir), "utf8").split("\n").filter((l) => /^\s*#/.test(l));
  const advised = files.filter((f) => commentLines(f).some((l) => npmSecrets(l).length || /NODE_AUTH_TOKEN\s*:/i.test(l)));
  ok(advised.length === 0, `no workflow comment advises binding an npm secret or NODE_AUTH_TOKEN (${advised.join(", ") || "none"})`);
  // deploy.yml's environment is a branch policy with no reviewer: its
  // comments must not describe an approval pause its jobs do not have.
  const envs = [...new Set(readFileSync(new URL("deploy.yml", dir), "utf8").split("\n").map((l) => /^\s+environment:\s*["']?([^"'#]+?)["']?\s*$/.exec(l)?.[1]).filter(Boolean))];
  const pauses = commentLines("deploy.yml").filter((l) => /human approval|required reviewer|pauses? for/i.test(l));
  ok(envs.length === 1 && pauses.length === 0, `deploy.yml binds one environment (${envs.join(", ")}) and no comment there describes a reviewer pause (${pauses.length} such lines)`);
  const dumps = files.filter((f) => liveLines(f).some((l) => /toJSON\(\s*secrets\s*\)/i.test(l)));
  ok(dumps.length === 0, `no workflow hands a step every secret through toJSON(secrets) (${dumps.join(", ") || "none"})`);
  // A token can reach npm without an env binding: a run line that sets the
  // registry auth key, writes it to an npmrc, or logs in. The one auth line a
  // step may touch is the publish preflight's deletion of an empty one.
  const AUTH_WRITE = /npm\s+(?:config\s+set|set|login|adduser)\b[^\n]*(?:_auth|registry)|_authToken\s*=|\bnpm\s+(?:login|adduser)\b/;
  const writers = files.flatMap((f) => liveLines(f).filter((l) => AUTH_WRITE.test(l) && !/sed -i\.bak '\/_authToken\/d'/.test(l)).map((l) => `${f}: ${l.trim().slice(0, 60)}`));
  ok(writers.length === 0, `no workflow step sets, writes or logs in with an npm auth token (${writers.join("; ") || "none"})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
