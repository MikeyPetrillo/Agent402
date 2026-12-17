#!/usr/bin/env node
// No workflow and no CI script pulls a container image from Docker Hub
// (scripts/lib/ci-images.js), offline:
//   - every service image, job container and `docker://` action in
//     .github/workflows/*.yml is on Google's Docker Hub mirror, pinned by digest,
//     and one image name carries one digest everywhere;
//   - every `docker pull`, `run` and `create` in a workflow step or a script under
//     scripts/ci/ names a mirror image or an image the step built (a variable);
//   - every `docker build` reads a Dockerfile moved to the mirror
//     (scripts/ci/mirror-dockerfile.js, or a mirror FROM it writes itself), never
//     a repo Dockerfile as it stands;
//   - each repo Dockerfile is digest-pinned, so a CI build moves to the same image;
//   - controls: each planted Docker Hub form is refused and each allowed form accepted.
// Why: a runner's anonymous pull of redis:7-alpine was answered "denied" with a
// bot-challenge page three times and the job died before any test ran.
//
//   node scripts/test-ci-image-registries.js
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pushAll } from "./lib/spread-safe.js";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { isAllowedImage, imageName, mirrorDockerfile, workflowImages, dockerCommands, isShellVariable, MIRROR } from "./lib/ci-images.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const D = (c) => "sha256:" + c.repeat(64);
const BUILD_SOURCE = /scripts\/ci\/mirror-dockerfile\.js|mirror\.gcr\.io\/library\//;

/** Findings for one workflow text: [string]. */
function workflowFindings(name, text) {
  const out = [];
  let wf;
  try { wf = load(text); } catch (e) { return [`${name}: does not parse (${e.message})`]; }
  for (const { where, image } of workflowImages(wf)) {
    if (!isAllowedImage(image)) out.push(`${name} ${where}: ${image} is not a digest-pinned ${MIRROR} image`);
  }
  for (const [jobName, job] of Object.entries(wf?.jobs || {})) {
    for (const [i, step] of (job?.steps || []).entries()) {
      if (typeof step?.run === "string") pushAll(out, shellFindings(`${name} jobs.${jobName}.steps[${i}]`, step.run));
    }
  }
  return out;
}

/** Findings for one shell text (a step's run or a script). */
function shellFindings(where, text) {
  const out = [];
  for (const c of dockerCommands(text)) {
    if (c.verb === "pull" || c.verb === "run" || c.verb === "create") {
      if (!c.image) out.push(`${where}: docker ${c.verb} names no image (${c.line})`);
      else if (!isShellVariable(c.image) && !isAllowedImage(c.image)) out.push(`${where}: docker ${c.verb} ${c.image} is not a digest-pinned ${MIRROR} image`);
    } else if (!(c.stdinDockerfile || c.file) || !BUILD_SOURCE.test(text)) {
      out.push(`${where}: docker build must read a Dockerfile moved to the mirror (scripts/ci/mirror-dockerfile.js), not ${c.file ? `-f ${c.file}` : "the context's Dockerfile"} (${c.line})`);
    }
  }
  return out;
}

const WF_DIR = join(ROOT, ".github/workflows");
const workflows = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f)).map((f) => ({ name: `.github/workflows/${f}`, text: readFileSync(join(WF_DIR, f), "utf8") }));
const ciScripts = [];
const walk = (dir) => { for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) { const p = `${dir}/${e.name}`; if (e.isDirectory()) walk(p); else if (/\.(?:sh|bash)$/.test(e.name)) ciScripts.push({ name: p, text: readFileSync(join(ROOT, p), "utf8") }); } };
walk("scripts/ci");

// ---- the tree as it stands ----
const findings = [...workflows.flatMap((w) => workflowFindings(w.name, w.text)), ...ciScripts.flatMap((s) => shellFindings(s.name, s.text))];
ok(findings.length === 0, `no workflow or CI script pulls from Docker Hub${findings.length ? `:\n  ${findings.join("\n  ")}` : ""}`);

const allImages = workflows.flatMap((w) => { try { return workflowImages(load(w.text)).map((x) => ({ ...x, file: w.name })); } catch { return []; } });
const deploy = allImages.filter((x) => x.file.endsWith("/deploy.yml"));
ok(deploy.some((x) => imageName(x.image) === "redis") && deploy.some((x) => imageName(x.image) === "postgres"), `the scan reads deploy.yml's service images (${deploy.length} found: redis and postgres among them)`);
const byName = new Map();
for (const x of allImages) { const n = imageName(x.image); byName.set(n, new Set([...(byName.get(n) || []), String(x.image).split("@")[1]])); }
const split = [...byName].filter(([, d]) => d.size > 1);
ok(split.length === 0, `one image name carries one digest in every workflow${split.length ? ` (${split.map(([n, d]) => `${n}: ${[...d].join(", ")}`).join("; ")})` : ""}`);

const ffmpeg = ciScripts.find((s) => s.name === "scripts/ci/image-ffmpeg.sh");
const ffBuild = ffmpeg && dockerCommands(ffmpeg.text).find((c) => c.verb === "build");
ok(ffBuild?.stdinDockerfile === true && /printf 'FROM mirror\.gcr\.io\/library\/%s/.test(ffmpeg.text), "the media image's build reads its Dockerfile from stdin, written with the base's digest on the mirror");
const dbc = workflows.find((w) => w.name.endsWith("/docker-build-check.yml"));
const dbcBuilds = dbc ? dockerCommands(dbc.text).filter((c) => c.verb === "build") : [];
ok(dbcBuilds.length === 3 && dbcBuilds.every((c) => c.file && /^\$RUNNER_TEMP\/Dockerfile\./.test(c.file)) && /mirror-dockerfile\.js Dockerfile >/.test(dbc.text) && /mirror-dockerfile\.js services\/lightning-wallet\/Dockerfile >/.test(dbc.text) && /mirror-dockerfile\.js services\/backup-vault\/Dockerfile >/.test(dbc.text), "the build check builds the main, wallet and backup vault images from their Dockerfiles moved to the mirror");

// ---- each repo Dockerfile CI builds is digest-pinned, and moves to the same digest ----
for (const f of ["Dockerfile", "Dockerfile.worker", "services/lightning-wallet/Dockerfile"]) {
  const src = readFileSync(join(ROOT, f), "utf8");
  let moved = null, err = null;
  try { moved = mirrorDockerfile(src); } catch (e) { err = e.message; }
  const before = src.split("\n").filter((l) => /^\s*FROM\s/i.test(l));
  const after = (moved || "").split("\n").filter((l) => /^\s*FROM\s/i.test(l));
  ok(!err && after.length === before.length && after.every((l, i) => {
    const ref = l.split(/\s+/)[1];
    const orig = before[i].split(/\s+/)[1];
    return isAllowedImage(ref) && ref === MIRROR + orig.replace(/^(?:docker\.io\/)?(?:library\/)?/, "");
  }), `${f}: every FROM moves to the same digest on the mirror${err ? ` (${err})` : ""}`);
  ok(moved !== null && moved.replace(/^(\s*FROM\s+)mirror\.gcr\.io\/library\//gim, "$1") === src, `${f}: nothing but the FROM registry changes`);
}
const cli = spawnSync(process.execPath, [join(ROOT, "scripts/ci/mirror-dockerfile.js"), "-"], { input: "FROM node:24-slim\n", encoding: "utf8" });
ok(cli.status === 1 && /not a digest-pinned/.test(cli.stderr) && cli.stdout === "", "the CLI refuses a FROM with no digest and prints nothing");
const cliOk = spawnSync(process.execPath, [join(ROOT, "scripts/ci/mirror-dockerfile.js"), "-"], { input: `FROM node:24-slim@${D("a")} AS deps\nFROM deps\n`, encoding: "utf8" });
ok(cliOk.status === 0 && cliOk.stdout === `FROM mirror.gcr.io/library/node:24-slim@${D("a")} AS deps\nFROM deps\n`, "the CLI moves a pinned FROM and keeps a stage name");

// ---- controls ----
const wfWith = (svcImage) => `on: push\njobs:\n  t:\n    runs-on: ubuntu-24.04\n    services:\n      redis:\n        image: ${svcImage}\n    steps:\n      - run: echo hi\n`;
ok(workflowFindings("plant", wfWith("redis:7-alpine")).length === 1, "control: a Docker Hub service image is refused");
ok(workflowFindings("plant", wfWith(`redis:7-alpine@${D("b")}`)).length === 1, "control: a Docker Hub service image pinned by digest is still refused");
ok(workflowFindings("plant", wfWith("mirror.gcr.io/library/redis:7-alpine")).length === 1, "control: a mirror image with no digest is refused");
ok(workflowFindings("plant", wfWith(`docker.io/library/redis@${D("b")}`)).length === 1, "control: docker.io named outright is refused");
ok(workflowFindings("plant", wfWith(`mirror.gcr.io/library/redis:7-alpine@${D("b")}`)).length === 0, "control: a digest-pinned mirror image is accepted");
ok(workflowFindings("plant", `on: push\njobs:\n  t:\n    runs-on: x\n    container: node:24\n    steps:\n      - run: echo\n`).length === 1, "control: a Docker Hub job container is refused");
ok(workflowFindings("plant", `on: push\njobs:\n  t:\n    runs-on: x\n    container:\n      image: node:24\n    steps:\n      - run: echo\n`).length === 1, "control: a Docker Hub job container (image form) is refused");
ok(workflowFindings("plant", `on: push\njobs:\n  t:\n    runs-on: x\n    steps:\n      - uses: docker://alpine:3\n`).length === 1, "control: a docker:// action from Docker Hub is refused");
const step = (run) => workflowFindings("plant", `on: push\njobs:\n  t:\n    runs-on: x\n    steps:\n      - run: |\n${run.split("\n").map((l) => `          ${l}`).join("\n")}\n`);
ok(step("docker pull redis:7").length === 1, "control: docker pull from Docker Hub is refused");
ok(step("docker run --rm -e A=1 -v /x:/y --name n node:24-slim node -v").length === 1, "control: docker run of a Docker Hub image (after flags with values) is refused");
ok(step("docker run -d --name a \\\n  -p 1:1 \\\n  postgres:16").length === 1, "control: docker run across continuation lines is read whole");
ok(step(`docker run --rm "$IMAGE" true\ndocker run --rm mirror.gcr.io/library/node:24@${D("c")} true`).length === 0, "control: a built image (variable) and a mirror image run");
ok(step("docker build -t x .").length === 1, "control: docker build of the context's own Dockerfile is refused");
ok(step('docker build -f "$RUNNER_TEMP/D" -t x .').length === 1, "control: docker build -f of a file no mirror step wrote is refused");
ok(step('node scripts/ci/mirror-dockerfile.js Dockerfile > "$RUNNER_TEMP/D"\ndocker build -f "$RUNNER_TEMP/D" -t x .').length === 0, "control: docker build of a Dockerfile moved to the mirror is accepted");
ok(shellFindings("plant.sh", "printf 'FROM %s\\n' \"$base\" | docker build -q -t \"$tag\" - >/dev/null").length === 1, "control: a stdin build whose FROM is not on the mirror is refused");
ok(shellFindings("plant.sh", "# docker pull redis:7 (a comment)\necho docker-pull").length === 0, "control: a comment or a word that only contains docker is not a pull");
let threw = null;
try { mirrorDockerfile(`FROM ghcr.io/x/y@${D("d")}\n`); } catch (e) { threw = e.message; }
ok(/not a digest-pinned Docker Hub/.test(threw || ""), "control: a FROM on another registry is not silently passed through");
threw = null;
try { mirrorDockerfile("ARG BASE\nFROM ${BASE}\n"); } catch (e) { threw = e.message; }
ok(threw !== null, "control: a FROM read from a build argument is refused (the guard cannot see what it pulls)");
ok(mirrorDockerfile(`FROM --platform=linux/amd64 node:24@${D("e")} AS a\nFROM scratch\nFROM a\n`) === `FROM --platform=linux/amd64 mirror.gcr.io/library/node:24@${D("e")} AS a\nFROM scratch\nFROM a\n`, "control: a platform flag, scratch and a stage name are kept");

// The guard runs in exactly one CI lane.
const lanes = readdirSync(join(ROOT, "scripts/ci/lanes")).filter((f) => readFileSync(join(ROOT, "scripts/ci/lanes", f), "utf8").includes("t node scripts/test-ci-image-registries.js"));
ok(lanes.length === 1 && existsSync(join(ROOT, "scripts/ci/mirror-dockerfile.js")), `this guard runs in one CI lane (${lanes.join(", ") || "none"})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
