// The paid canary's Lightning leg, run in a process of its own
// (runLightningLegInChild, scripts/canary-lightning-leg.js). Its environment
// holds only the canary's Lightning seed and network, the target and the
// heartbeat tokens; it prints one result line for the parent.
import { runLightningLeg, canaryLightningWallet, canaryRateUsd, printLightningChildResult } from "./canary-lightning-leg.js";

const env = { ...process.env };
if (env.LIGHTNING_LEG_REPORT_ENV === "1") {
  await printLightningChildResult({ kind: "skip", detail: "environment report", envKeys: Object.keys(env).sort(), argv: process.argv.slice(1), heartbeatTokens: Object.keys(JSON.parse(env.LIGHTNING_LEG_HEARTBEAT_TOKENS || "{}")).length });
  process.exit(0);
}
// The seed is read once from the copy; the SDK never finds it in process.env.
delete process.env.LIGHTNING_CANARY_MNEMONIC;
let tokens = {};
try { tokens = JSON.parse(env.LIGHTNING_LEG_HEARTBEAT_TOKENS || "{}") || {}; } catch { tokens = {}; }
const fetchImpl = (input, init) => {
  const token = tokens[Math.floor(Date.now() / 60_000)];
  if (!token) return fetch(input, init);
  const req = new Request(input, init);
  req.headers.set("X-Heartbeat-Token", token);
  return fetch(req);
};
try {
  const out = await runLightningLeg({ target: env.LIGHTNING_LEG_TARGET, fetchImpl, walletOf: () => canaryLightningWallet(env), rateUsd: canaryRateUsd });
  await printLightningChildResult(out);
  process.exit(0);
} catch (e) {
  await printLightningChildResult({ error: String(e?.message || e).slice(0, 300) });
  process.exit(1);
}
