#!/usr/bin/env node
// Pins the connector's one live purchase per CI run (owner decision D15,
// scripts/mcp-live-purchase.js), offline:
//   - the workflow: one step, in the job that installs the official @x402/mcp
//     client (after the install), on push runs of main or the dev branch of
//     this repository only (never pull_request, never a fork), continue-on-error
//     (a production probe never gates the deploy), BURNER_KEY in
//     that step's env and no other step of the job, a per-run cap at or under
//     the script's hard cap, the other keys blanked;
//   - the local runner skips it by rule (it never runs on a workstation);
//   - the script refuses, before any key or read, outside such a run;
//   - under the burner's low-water mark, or with either reading unread, it
//     fails naming why and buys nothing;
//   - a price over the cap, an offer that is not the listing's own, or a
//     selected accept that is not the exact Base USDC one at list price to the
//     published address is never signed; one signature per run at most;
//   - a clean run buys once and exits 0.
// No network, no key of ours: the client and every read are stubs.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { load } from "js-yaml";
import { readFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";
import { livePurchase, runRefusal, runCapMicros, selectedProblems, HARD_CAP_USD, RUN_REFS, DEV_BRANCH } from "./mcp-live-purchase.js";
import { MCP_LISTING_ASSET } from "./lib/mcp-listings.js";
import { usdMicros } from "./lib/keepalive-plan.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the workflow
const wf = load(expandedDeployWorkflow());
const holders = [];
for (const [name, job] of Object.entries(wf.jobs || {})) (job.steps || []).forEach((s, i) => { if (/(^|\s)node scripts\/mcp-live-purchase\.js\b/m.test(String(s.run || ""))) holders.push({ name, job, s, i }); });
ok(holders.length === 1, `exactly one step runs the live purchase (${holders.map((h) => h.name).join(", ")})`);
const { name: jobName, job, s: step, i: at } = holders[0] || { job: { steps: [] }, s: {} };
const installAt = job.steps.findIndex((s) => /npm install --no-save[^\n]*@x402\/mcp@/.test(String(s.run || "")));
ok(installAt >= 0 && installAt < at, `it runs in the job that installs @x402/mcp, after the install (${jobName})`);
const cond = String(step.if || "").replace(/\s+/g, " ").trim();
ok(cond === `github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/${DEV_BRANCH}') && github.event.repository.fork == false`, `only push runs of main or the dev branch, never a fork (${cond})`);
ok(!/pull_request/.test(cond) && RUN_REFS.length === 2, "no pull_request run may buy");
ok(step.env?.BURNER_KEY === "${{ secrets.BURNER_KEY }}" && step.env?.REPO_IS_FORK === "${{ github.event.repository.fork }}", "the step holds the burner key and the fork flag");
const others = job.steps.filter((s, i) => i !== at && JSON.stringify(s.env || {}).includes("BURNER_KEY"));
ok(!others.length && !JSON.stringify(job.env || {}).includes("BURNER_KEY"), "no other step of the job, and not the job's env, holds the burner key");
ok(Number(step.env?.LIVE_PURCHASE_MAX_USD) > 0 && Number(step.env.LIVE_PURCHASE_MAX_USD) <= HARD_CAP_USD, `the per-run cap is at or under the hard cap (${step.env?.LIVE_PURCHASE_MAX_USD})`);
ok(["UPSTREAM_COSTS_JSON", "BRAVE_API_KEY", "FRED_API_KEY", "FRED_API_KEY_V2"].every((k) => step.env?.[k] === ""), "the job's other keys are blank in the step");
ok(Number(step["timeout-minutes"]) > 0 && Number(step["timeout-minutes"]) <= 10, "the step is time-bounded");
ok(step["continue-on-error"] === true, "the step is a production probe that reports and never gates the lane (continue-on-error)");
{
  const { planJob } = await import("./ci/run-test-job.js");
  const p = planJob(jobName);
  ok(p.steps[at]?.action === "skip" && p.steps[at]?.rule === "live-purchase", "the local runner skips it by rule");
}

// ---- refusal before any key or read
const pushEnv = { GITHUB_ACTIONS: "true", CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", REPO_IS_FORK: "false" };
ok(runRefusal(pushEnv) === null && runRefusal({ ...pushEnv, GITHUB_REF: `refs/heads/${DEV_BRANCH}` }) === null, "a push run of main or the dev branch may buy");
ok(/never runs locally/.test(runRefusal({ ...pushEnv, GITHUB_ACTIONS: "" })) && /never runs locally/.test(runRefusal({})), "a local run refuses");
ok(/pull_request/.test(runRefusal({ ...pushEnv, GITHUB_EVENT_NAME: "pull_request" })), "a pull_request run refuses");
ok(runRefusal({ ...pushEnv, GITHUB_REF: "refs/heads/other" }) !== null, "another branch refuses");
ok(/fork/.test(runRefusal({ ...pushEnv, REPO_IS_FORK: "true" })) && /fork/.test(runRefusal({ ...pushEnv, REPO_IS_FORK: "" })), "a fork, or an unread fork flag, refuses");
ok(runCapMicros({ LIVE_PURCHASE_MAX_USD: "5" }) === usdMicros(HARD_CAP_USD) && runCapMicros({ LIVE_PURCHASE_MAX_USD: "0.002" }) === 2000 && runCapMicros({}) === usdMicros(HARD_CAP_USD), "the run's cap never passes the hard cap");

// ---- the purchase, driven offline
const KEY = generatePrivateKey();
const PAYTO = "0x" + "ab".repeat(20);
const ORIGIN = "https://agent402.tools";
const pricing = { endpoints: [{ slug: "us-macro-series", method: "POST", path: "/api/us-macro-series", price: "$0.001" }] };
const manifest = { payment: { x402: { payTo: PAYTO } } };
const offer = (o = {}) => ({ x402Version: 2, resource: { url: `${ORIGIN}/mcp` }, extensions: { bazaar: { info: { input: { type: "mcp", toolName: "macro.series", transport: "streamable-http", inputSchema: { type: "object" }, example: { seriesId: "UNRATE" } } }, schema: {} } }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: MCP_LISTING_ASSET, amount: "1000", payTo: PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...o }] });
const run = async ({ env = {}, prices = pricing, bal = 50_000_000, mark = 20, pr = offer(), sel = null, signTwice = false } = {}) => {
  const errs = [], calls = { connect: 0, call: 0, signed: 0 };
  const code = await livePurchase({
    env: { ...pushEnv, BURNER_KEY: KEY, TARGET_URL: ORIGIN, LIVE_PURCHASE_MAX_USD: "0.01", ...env },
    log: () => {}, err: (m) => errs.push(m),
    fetchJson: async (u) => (u.endsWith("/api/pricing") ? prices : manifest),
    balanceMicros: async () => { if (bal === null) throw new Error("unread"); return bal; },
    lowWater: () => mark,
    connect: async ({ approve, beforeSign }) => {
      calls.connect++;
      return {
        close: async () => {},
        callTool: async () => {
          calls.call++;
          if (!approve({ paymentRequired: pr })) throw new Error("payment approval denied");
          for (let n = 0; n < (signTwice ? 2 : 1); n++) {
            const v = await beforeSign({ paymentRequired: pr, selectedRequirements: sel || pr.accepts[0] });
            if (v?.abort) throw new Error(`aborted: ${v.reason}`);
            calls.signed++;
          }
          return { content: [], isError: false, paymentMade: true, paymentResponse: { success: true, transaction: "0x1", network: "eip155:8453" } };
        },
      };
    },
  });
  return { code, errs, calls };
};
let r = await run();
ok(r.code === 0 && r.calls.call === 1 && r.calls.signed === 1, `a clean push run buys once, one signature (${JSON.stringify(r.calls)})`);
r = await run({ env: { GITHUB_EVENT_NAME: "pull_request" } });
ok(r.code === 2 && r.calls.connect === 0, "a pull_request run reads nothing and connects to nothing");
r = await run({ env: { TARGET_URL: "https://elsewhere.example" } });
ok(r.code === 2 && r.calls.connect === 0 && /not our service/.test(r.errs.join(" ")), "a target that is not our service is refused before any key is read");
r = await run({ env: { BURNER_KEY: "" } });
ok(r.code === 1 && /BURNER_KEY/.test(r.errs.join(" ")) && r.calls.connect === 0, "a push run with no key fails, naming it");
r = await run({ bal: 19_000_000, mark: 20 });
ok(r.code === 1 && /low-water/.test(r.errs.join(" ")) && r.calls.connect === 0, "a burner under its low-water mark fails clearly and buys nothing");
r = await run({ bal: null });
ok(r.code === 1 && r.calls.connect === 0, "an unread balance buys nothing");
r = await run({ mark: null });
ok(r.code === 1 && r.calls.connect === 0, "an unread low-water mark buys nothing");
r = await run({ prices: { endpoints: [{ ...pricing.endpoints[0], price: "$0.02" }] } });
ok(r.code === 1 && /over the run's cap/.test(r.errs.join(" ")) && r.calls.connect === 0, "a list price over the cap is never asked for");
r = await run({ pr: offer({ payTo: "0x" + "cd".repeat(20) }) });
ok(r.code === 1 && r.calls.signed === 0 && /not the listing's own/.test(r.errs.join(" ")), "an offer paying another address is never signed");
r = await run({ pr: offer({ amount: "5000" }) });
ok(r.code === 1 && r.calls.signed === 0, "an offer over the list price is never signed");
r = await run({ sel: { ...offer().accepts[0], network: "eip155:42220" } });
ok(r.code === 1 && r.calls.signed === 0, "a selected accept on another chain is never signed");
r = await run({ signTwice: true });
ok(r.code === 1 && r.calls.signed === 1, "a second signature in one run is refused");
ok(selectedProblems({ scheme: "exact", network: "eip155:8453", asset: MCP_LISTING_ASSET, amount: "1000", payTo: PAYTO }, { micros: 1000, capMicros: 1000, payTo: PAYTO }).length === 0 && selectedProblems({ scheme: "exact", network: "eip155:8453", asset: MCP_LISTING_ASSET, amount: "1000", payTo: PAYTO }, { micros: 1000, capMicros: 999, payTo: PAYTO }).length === 1, "the selected accept is held to the run's cap too");
ok(privateKeyToAccount(KEY).address.length === 42, "fixture key is a throwaway");
ok(!/console\.log\([^)]*(micros|capMicros|bal)\b/.test(readFileSync(new URL("./mcp-live-purchase.js", import.meta.url), "utf8")), "the run log prints no price, cap or balance");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
