// The paid canary's Lightning leg, run in a workflow job of its own on its own
// runner (.github/workflows/paid-canary.yml, job lightning-leg), never beside
// the canary's buy job. The step's environment holds only the canary's
// Lightning seed and network, the target and where the heartbeat tokens and
// the result live; it writes one result line to LIGHTNING_LEG_RESULT_FILE,
// which the job hands to the buy job as an output
// (scripts/canary-lightning-result.js reads it there).
//
// The legs run one after the other with one wallet: the MPP `lightning` leg
// (the line's own kind and detail, as before), then the x402 lnbtc and the
// L402 legs (the line's `legs`). The line is written again after each leg,
// and a leg is marked unfinished before it starts, so a leg stopped at the
// deadline reads as a warn and the legs before it keep their results.
//
// No leg starts while a production deploy is in progress or with the step's
// own deadline near (scripts/lib/canary-leg-hold.js): a leg not started is a
// skip that says so, and no leg after it starts.
//
//   LIGHTNING_LEG_TARGET (or TARGET_URL)  the server to call
//   LIGHTNING_LEG_HEARTBEAT_FILE          the tokens, unsealed by the job's step
//   LIGHTNING_LEG_RESULT_FILE             where the result line goes
import { existsSync, readFileSync } from "node:fs";
import { runLightningLeg, runLnbtcLeg, runL402Leg, canaryLightningWallet, canaryRateUsd } from "./canary-lightning-leg.js";
import { writeLightningLegResult } from "./canary-lightning-result.js";
import { assertOwnPaidTarget } from "./lib/buyer-guard.js";
import { createLegHold } from "./lib/canary-leg-hold.js";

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
  // One wallet for every leg (loaded on first use).
  let walletP = null;
  const walletOf = () => (walletP ||= canaryLightningWallet(env));
  const args = { target, fetchImpl, walletOf, rateUsd: canaryRateUsd };
  const UNFINISHED = { kind: "warn", detail: "the leg started and did not finish (whether an invoice was paid is not known)" };
  const out = { ...UNFINISHED, legs: {} };
  const write = () => { if (resultFile) writeLightningLegResult(resultFile, out); };
  write();
  const legHold = createLegHold({ env, target, targetFetch: fetchImpl });
  const notStarted = (why) => ({ kind: "skip", detail: `not started: ${why}`.slice(0, 300) });
  const held = await legHold.check();
  Object.assign(out, held ? notStarted(held) : await runLightningLeg(args).catch((e) => ({ kind: "warn", detail: `errored: ${String(e?.message || e).slice(0, 200)}` })));
  for (const [name, run] of [["lnbtc", runLnbtcLeg], ["l402", runL402Leg]]) {
    const why = await legHold.check();
    if (why) { out.legs[name] = notStarted(why); write(); console.log(`lightning ${name} leg: skip: ${out.legs[name].detail}`); continue; }
    out.legs[name] = UNFINISHED;
    write();
    out.legs[name] = await run(args).catch((e) => ({ kind: "warn", detail: `errored: ${String(e?.message || e).slice(0, 200)}` }));
    console.log(`lightning ${name} leg: ${out.legs[name].kind}: ${out.legs[name].detail}`);
  }
  finish(out, 0);
} catch (e) {
  finish({ error: String(e?.message || e).slice(0, 300) }, 1);
}
