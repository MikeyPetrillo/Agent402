#!/usr/bin/env node
// Print one deploy.yml step's `run` as a bash script, to run it elsewhere
// with the same text: the weekly date-rot sweep (.github/workflows/date-rot.yml)
// installs what the push lanes install per job (the real HTTP clients, the
// x402 MCP client, the facilitator's packages, the OCR language data) from
// the lanes' own steps, so a pin moved there moves here with no second copy.
//
//   node scripts/ci/deploy-step-run.js <job> <step name> | bash
//
// The step is found by its exact name in the job; its working-directory
// becomes a `cd`. A missing job or step, or one with no `run`, exits 2.
import { readFileSync } from "node:fs";
import { load } from "js-yaml";

const [job, name] = process.argv.slice(2);
const wf = load(readFileSync(new URL("../../.github/workflows/deploy.yml", import.meta.url), "utf8"));
const step = (wf?.jobs?.[job]?.steps || []).find((s) => s?.name === name);
if (!step || typeof step.run !== "string") {
  console.error(`deploy-step-run: no step named "${name}" with a run in job ${job}`);
  process.exit(2);
}
const cd = step["working-directory"] ? `cd ${JSON.stringify(step["working-directory"])}\n` : "";
process.stdout.write(`set -euo pipefail\n${cd}${step.run}${step.run.endsWith("\n") ? "" : "\n"}`);
