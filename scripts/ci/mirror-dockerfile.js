#!/usr/bin/env node
// Prints a repo Dockerfile with every Docker Hub FROM moved to the same digest
// on Google's Docker Hub mirror, for a CI build (scripts/lib/ci-images.js):
//
//   node scripts/ci/mirror-dockerfile.js Dockerfile > "$RUNNER_TEMP/Dockerfile.ci"
//   docker build -f "$RUNNER_TEMP/Dockerfile.ci" .
//
// The digest is kept, so the build reads the same base image production's
// Dockerfile names; only the registry it is pulled from changes. A FROM that
// is not digest-pinned exits 1 with the line named. No dependency.
import { readFileSync } from "node:fs";
import { mirrorDockerfile } from "../lib/ci-images.js";

const file = process.argv[2];
if (!file || process.argv.length > 3) {
  console.error("usage: node scripts/ci/mirror-dockerfile.js <Dockerfile | ->");
  process.exit(2);
}
try {
  process.stdout.write(mirrorDockerfile(readFileSync(file === "-" ? 0 : file, "utf8")));
} catch (e) {
  console.error(`::error::${file}: ${e.message}`);
  process.exit(1);
}
