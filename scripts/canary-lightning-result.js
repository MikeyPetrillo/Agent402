// The paid canary's Lightning leg, as the canary's main step sees it: the leg
// runs in a workflow step of its own (.github/workflows/paid-canary.yml, "Pay
// one call over Lightning"), whose environment holds the canary's Lightning
// seed and network, the target and the heartbeat tokens, and no other secret.
// It writes one result line to a file under $RUNNER_TEMP; the main step, which
// holds every other canary key, reads that line here and never loads the
// wallet SDK or starts a process that could. This module imports node
// built-ins only, so the steps that read POW_SECRET or the result load no
// outside code.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LIGHTNING_LEG_PATH = "/api/x402-trending";
export const LIGHTNING_LEG_TIMEOUT_MS = 150_000;
export const LIGHTNING_RESULT_PREFIX = "LIGHTNING_LEG_RESULT ";

/** The heartbeat marker (src/pow.js) for each minute from now to the leg's
 *  deadline: each one names a minute, not the secret it is made from. */
export function heartbeatTokensFor(secret, timeoutMs = LIGHTNING_LEG_TIMEOUT_MS, now = Date.now()) {
  const out = {};
  if (!secret) return out;
  const first = Math.floor(now / 60_000);
  for (let m = first; m <= first + Math.ceil(timeoutMs / 60_000) + 1; m++) out[m] = createHmac("sha256", secret).update(`heartbeat:${m}`).digest("base64url").slice(0, 32);
  return out;
}

/** The leg's result line, written by the leg's step. */
export function writeLightningLegResult(file, res) {
  writeFileSync(file, `${LIGHTNING_RESULT_PREFIX}${JSON.stringify(res)}\n`, { mode: 0o600 });
}

/**
 * The leg's result ({ kind, detail, ... }) as its step wrote it. With no file
 * named (a run outside the workflow) the leg is a skip, as a run with no
 * canary wallet is. A named file that is missing, or that holds no result,
 * throws, as the leg's own errors do: the canary records it as errored.
 */
export function readLightningLegResult(file) {
  if (!file) return { kind: "skip", detail: "the Lightning leg runs in a workflow step of its own; no result file is named (LIGHTNING_LEG_RESULT_FILE)" };
  if (!existsSync(file)) throw new Error("the lightning leg's step ended without a result");
  const line = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith(LIGHTNING_RESULT_PREFIX)).pop();
  let res = null;
  try { res = line ? JSON.parse(line.slice(LIGHTNING_RESULT_PREFIX.length)) : null; } catch { res = null; }
  if (res?.error) throw new Error(String(res.error));
  if (!res || typeof res.kind !== "string") throw new Error("the lightning leg's step ended without a result");
  return res;
}

// `node scripts/canary-lightning-result.js tokens <file>`: the heartbeat
// tokens for the leg's minutes, from POW_SECRET, written to <file> (the step
// that runs this holds POW_SECRET and nothing of the leg's).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "tokens") {
  const file = process.argv[3];
  if (!file) { console.error("usage: node scripts/canary-lightning-result.js tokens <file>"); process.exit(2); }
  const tokens = heartbeatTokensFor(String(process.env.POW_SECRET || "").trim());
  writeFileSync(file, JSON.stringify(tokens), { mode: 0o600 });
  console.log(`heartbeat tokens for the Lightning leg: ${Object.keys(tokens).length} minutes`);
}
