#!/usr/bin/env node
// The media suites' second CI run uses the ffmpeg the production image ships
// (scripts/ci/image-ffmpeg.sh), offline:
//   - the script builds on exactly the Dockerfile's runtime base (its last
//     FROM, digest included) plus that base's apt ffmpeg, read from the
//     Dockerfile on every run, and names no image or Debian release itself;
//   - it refuses a runtime base that is not a digest-pinned node image, and
//     fails with no Docker engine (never a silent skip);
//   - the image and the worker image get ffmpeg from the same base's apt, so
//     the base IS the release the step tests on;
//   - deploy.yml runs the media suites through it.
// Why: the video-join example answered 422 in production on Debian's ffmpeg
// 5.1 ("dimensions not set") while every CI run passed on Ubuntu's 6.1.
//
//   node scripts/test-image-ffmpeg.js
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, chmodSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SCRIPT = join(ROOT, "scripts/ci/image-ffmpeg.sh");
const froms = (file) => readFileSync(join(ROOT, file), "utf8").split("\n").filter((l) => /^FROM /.test(l)).map((l) => l.split(/\s+/)[1]);
const runtimeBase = froms("Dockerfile").at(-1);

// A tree holding the script, a Dockerfile and a recording `docker` on PATH.
function rig(dockerfile, { withDocker = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "a402-imgff-"));
  mkdirSync(join(dir, "scripts/ci"), { recursive: true });
  copyFileSync(SCRIPT, join(dir, "scripts/ci/image-ffmpeg.sh"));
  writeFileSync(join(dir, "Dockerfile"), dockerfile);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "docker.log");
  if (withDocker) {
    // `image inspect` misses, `build` records its stdin, `run` records its arguments.
    writeFileSync(join(bin, "docker"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$1" in image) exit 1;; build) cat >> "${log}"; exit 0;; run) exit 0;; esac\n`);
    chmodSync(join(bin, "docker"), 0o755);
  }
  // Only what the script needs from the system, so "no docker" is really none.
  for (const tool of ["awk", "sh", "bash", "cut", "printf", "sha256sum", "shasum", "id", "dirname", "cat", "perl"]) {
    const w = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (w && w.startsWith("/")) { try { spawnSync("ln", ["-s", w, join(bin, tool)]); } catch { /* absent */ } }
  }
  const r = spawnSync("bash", [join(dir, "scripts/ci/image-ffmpeg.sh"), "node", "scripts/test-video-join.js"], { encoding: "utf8", env: { PATH: bin, HOME: dir } });
  let recorded = "";
  try { recorded = readFileSync(log, "utf8"); } catch { /* no docker call */ }
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stderr: r.stderr, recorded };
}

// ---- the base comes from the Dockerfile, on every run ----
ok(/^node:[^@\s]+@sha256:[0-9a-f]{64}$/.test(runtimeBase || ""), `the Dockerfile's runtime base is a digest-pinned node image (${runtimeBase})`);
const real = rig(readFileSync(join(ROOT, "Dockerfile"), "utf8"));
ok(real.status === 0, `the script runs against a recording docker (${real.status} ${real.stderr.slice(0, 160)})`);
ok(real.recorded.includes(`FROM ${runtimeBase}\n`) && /apt-get install -y --no-install-recommends ffmpeg/.test(real.recorded), "it builds on exactly the Dockerfile's runtime base, with that base's apt ffmpeg");
const runLine = real.recorded.split("\n").find((l) => l.startsWith("run ")) || "";
ok(/ node scripts\/test-video-join\.js$/.test(runLine) && /--user \d+:\d+/.test(runLine) && runLine.includes("agent402-image-ffmpeg:"), "it runs the given command in that image as the runner's own user");
const other = "node:24.0.0-slim@sha256:" + "a".repeat(64);
const moved = rig(`FROM ${runtimeBase} AS deps\nFROM ${other}\n`);
ok(moved.status === 0 && moved.recorded.includes(`FROM ${other}\n`) && !moved.recorded.includes(`FROM ${runtimeBase}\n`), "control: a Dockerfile whose runtime base moves moves the step with it (the last FROM, not the builder's)");
const src = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
ok(!/node:\d|bookworm|trixie|bullseye|buster|ubuntu/i.test(src), "the script's code names no image tag and no release");

// ---- refusals ----
const loose = rig("FROM node:24-slim\n");
ok(loose.status === 1 && /not a digest-pinned node image/.test(loose.stderr) && loose.recorded === "", "a runtime base without a digest is refused before any docker call");
const none = rig(readFileSync(join(ROOT, "Dockerfile"), "utf8"), { withDocker: false });
ok(none.status === 1 && /no docker engine/.test(none.stderr), "with no Docker engine the step fails, never skips");

// ---- the image's ffmpeg is the base's apt ffmpeg, in both images ----
for (const file of ["Dockerfile", "Dockerfile.worker"]) {
  const text = readFileSync(join(ROOT, file), "utf8");
  const runtime = text.slice(text.lastIndexOf("\nFROM "));
  ok(/apt-get install -y --no-install-recommends ffmpeg\b/.test(runtime) && !/ffmpeg-static|johnvansickle|\/ffmpeg\.tar/i.test(text), `${file}: its ffmpeg is the runtime base's apt package`);
}
ok(froms("Dockerfile.worker").at(-1) === runtimeBase, `the worker image runs on the same base, so one Debian release serves both (${froms("Dockerfile.worker").at(-1)})`);

// ---- deploy.yml runs the media suites through it ----
const wf = expandedDeployWorkflow();
for (const s of ["test-video-join.js", "test-ffmpeg-novideo.js", "test-media.js", "test-answer-cap.js", "test-stt-cap.js"]) {
  ok(wf.includes(`bash scripts/ci/image-ffmpeg.sh node scripts/${s}`), `deploy.yml runs ${s} on the image's ffmpeg`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
