// The paid canary's gate asks whether a production deploy is in progress
// (.github/workflows/paid-canary.yml, job gate): a run of deploy.yml on main
// whose `deploy` job is running. When one is, the attempt buys nothing: the
// step writes skip=true and the paying jobs do not start. Node built-ins
// only; the job installs nothing and holds no wallet key.
//
// This step cannot fail: a read that errors leaves the attempt running, as
// every other gate read does (a guard that cannot check must not stop the
// monitor).
//
//   GITHUB_REPOSITORY   the repository to read
//   GH_TOKEN            the run's read-only token (actions: read)
import { appendFileSync } from "node:fs";
import { readDeployInProgress, DEPLOY_JOB_NAME, DEPLOY_WORKFLOW_FILE, DEPLOY_BRANCH } from "./lib/canary-leg-hold.js";

try {
  const d = await readDeployInProgress({ repo: process.env.GITHUB_REPOSITORY, token: (process.env.GH_TOKEN || "").trim() });
  if (d.inProgress) {
    console.log(`a production deploy is in progress (the ${DEPLOY_JOB_NAME} job of ${DEPLOY_WORKFLOW_FILE} run ${d.runId} on ${DEPLOY_BRANCH}) - this attempt buys nothing`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "skip=true\n");
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Paid legs skipped: a production deploy is in progress\n\nThe ${DEPLOY_JOB_NAME} job of ${DEPLOY_WORKFLOW_FILE} run ${d.runId} was running when this attempt started, so it buys nothing (a container being replaced cuts the calls it holds). The next scheduled attempt buys.\n`);
  } else if (d.unknown) {
    console.log(`deploy state could not be read (${d.unknown}) - proceeding (a gate that cannot check must not block)`);
  } else {
    console.log("no production deploy is in progress");
  }
} catch (e) {
  console.log(`deploy check errored (${String(e?.message || e).slice(0, 120)}) - proceeding`);
}
process.exit(0);
