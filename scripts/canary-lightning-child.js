// The paid canary's Lightning leg, run in a workflow job of its own on its own
// runner (.github/workflows/paid-canary.yml, job lightning-leg), never beside
// the canary's buy job. The step's environment holds only the canary's
// Lightning seed and network, the target and where the heartbeat tokens and
// the result live; it writes one result line to LIGHTNING_LEG_RESULT_FILE,
// which the job hands to the buy job as an output
// (scripts/canary-lightning-result.js reads it there).
//
//   LIGHTNING_LEG_TARGET (or TARGET_URL)  the server to call
//   LIGHTNING_LEG_HEARTBEAT_FILE          the tokens, unsealed by the job's step
//   LIGHTNING_LEG_RESULT_FILE             where the result line goes
import { existsSync, readFileSync } from "node:fs";
import { runLightningLeg, canaryLightningWallet, canaryRateUsd } from "./canary-lightning-leg.js";
import { writeLightningLegResult } from "./canary-lightning-result.js";
import { assertOwnPaidTarget } from "./lib/buyer-guard.js";

const env = { ...process.env };
const resultFile = env.LIGHTNING_LEG_RESULT_FILE;
const finish = (res, code) => {
  if (resultFile) writeLightningLegResult(resultFile, res);
  console.log(`lightning leg: ${res.kind || "error"}: ${res.detail || res.error || ""}`);
  process.exit(code);
};
if (env.LIGHTNING_LEG_REPORT_ENV === "1") finish({ kind: "skip", detail: "environment report", envKeys: Object.keys(env).sort(), argv: process.argv.slice(1) }, 0);
// The seed is read once from the copy; the SDK never finds it in process.env.
delete process.env.LIGHTNING_CANARY_MNEMONIC;
let tokens = {};
try { tokens = env.LIGHTNING_LEG_HEARTBEAT_FILE && existsSync(env.LIGHTNING_LEG_HEARTBEAT_FILE) ? JSON.parse(readFileSync(env.LIGHTNING_LEG_HEARTBEAT_FILE, "utf8")) || {} : {}; } catch { tokens = {}; }
const fetchImpl = (input, init) => {
  const token = tokens[Math.floor(Date.now() / 60_000)];
  if (!token) return fetch(input, init);
  const req = new Request(input, init);
  req.headers.set("X-Heartbeat-Token", token);
  return fetch(req);
};
try {
  // The same refusal the canary makes of a target that is not our service.
  const target = assertOwnPaidTarget(env.LIGHTNING_LEG_TARGET || env.TARGET_URL || "https://agent402.tools", "canary-lightning-leg", { env, throwOnRefuse: true });
  const out = await runLightningLeg({ target, fetchImpl, walletOf: () => canaryLightningWallet(env), rateUsd: canaryRateUsd });
  finish(out, 0);
} catch (e) {
  finish({ error: String(e?.message || e).slice(0, 300) }, 1);
}
