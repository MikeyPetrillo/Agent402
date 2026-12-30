#!/usr/bin/env node
// Is the burner wallet busy? The check the receipt log's daily job runs right
// before it signs and again right before it sends
// (.github/workflows/receipt-log-publish.yml), so it never takes a place in
// the shared concurrency group while another run that signs with the burner
// is queued, waiting or running: a job that joins a group replaces whichever
// run was waiting in it. Busy means yield: this run does nothing with the
// wallet and a later run catches up.
//
// Built-ins only (no dependency is installed in the job that runs it), and
// kept apart from scripts/receipt-log-publish-job.js so that the script that
// signs holds no GitHub token and the script that holds one never sees a key.
//
//   GH_TOKEN=... node scripts/receipt-log-burner-busy.js [--wait-minutes <n>]
//
// Writes busy=true|false to the step outputs and one line to the run summary.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SELF_WORKFLOW = "receipt-log-publish.yml";
/**
 * Every other workflow that takes the burner key (scripts/test-receipt-log-hardening.js
 * holds this list to the workflows directory). A job can be in one concurrency
 * group only and these do not share one, so this job looks for a queued,
 * waiting or running run of any of them before it signs and again before it
 * sends, and yields when it finds one.
 */
export const BURNER_WORKFLOWS = Object.freeze([
  "agentkit-data-to-deploy.yml", "agentkit-live.yml", "announce.yml", "bazaar-keepalive-tail.yml",
  "bazaar-keepalive.yml", "bazaar-mcp-listings.yml", "bazaar-presence.yml", "buyer-journey.yml",
  "deploy.yml", "fund-base-wallet.yml", "fund-tempo-fee-payer.yml", "load-run.yml",
  "mpp-probe.yml", "openrouter-tts-probe.yml", "paid-canary.yml", "paid-demo.yml",
  "refund.yml", "repeat-use-check.yml", "spend.yml", "tempo-canary-verify.yml",
  "tempo-sor-live.yml", "tempo-subscription-canary.yml", "tempo-volume.yml", "tollbooth-cdp-live.yml",
]);
/** The contract every chain of this family carries for quoting a transaction's data fee. */

/**
 * Is another run that signs with the burner queued, waiting or running? Reads
 * the repository's runs in every state that is not finished. Another burner
 * workflow, or another run of this workflow, means busy; so does a list that
 * cannot be read. With waitMs it looks again until the burner is free or the
 * time is up. Answers { busy, by: [workflow file] }.
 */
export async function runBurnerBusy({ repo, token, selfRunId, workflows = BURNER_WORKFLOWS, fetchImpl = globalThis.fetch, waitMs = 0, pollMs = 60_000, log = console.log } = {}) {
  const watched = new Set([...workflows, SELF_WORKFLOW]);
  const look = async () => {
    const by = new Set();
    for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
      let runs = null;
      try {
        const r = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs?status=${status}&per_page=100`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "receipt-log-burner-busy" } });
        runs = r.ok ? (await r.json())?.workflow_runs : null;
      } catch { runs = null; }
      if (!Array.isArray(runs)) { by.add(`unreadable (${status})`); continue; }
      for (const run of runs) {
        const file = String(run.path || "").split("@")[0].split("/").pop();
        if (watched.has(file) && String(run.id) !== String(selfRunId)) by.add(file);
      }
    }
    return [...by];
  };
  const until = Date.now() + waitMs;
  for (;;) {
    const by = await look();
    if (!by.length) return { busy: false, by };
    if (Date.now() >= until) { log(`The burner is busy (${by.join(", ")}): this run yields and a later run catches up.`); return { busy: true, by }; }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function main(argv) {
  const i = argv.indexOf("--wait-minutes");
  const waitMs = Math.max(0, Number(i >= 0 ? argv[i + 1] : 0) || 0) * 60_000;
  const r = await runBurnerBusy({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GH_TOKEN, selfRunId: process.env.GITHUB_RUN_ID, waitMs });
  const out = process.env.GITHUB_OUTPUT, sum = process.env.GITHUB_STEP_SUMMARY;
  if (out) appendFileSync(out, `busy=${r.busy}\n`); else console.log(`busy=${r.busy}`);
  if (r.busy && sum) appendFileSync(sum, `The burner was busy (${r.by.join(", ")}): this step yielded. Nothing was displaced; a later run catches up.\n\n`);
  return 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`receipt-log-burner-busy: ${String(e?.message || e).slice(0, 200)}`); console.log("busy=true"); if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "busy=true\n"); process.exit(0); });
}
